// Package arc reads an ARC scale set and its current listener.
package arc

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/apimachinery/pkg/util/validation"

	"relayrunner.dev/connector-arc/internal/report"
)

type Pool struct {
	Organization, Namespace, ScaleSet, ListenerNamespace string
}

func (p Pool) Validate() error {
	if len(validation.IsDNS1123Label(p.Namespace)) != 0 || len(validation.IsDNS1123Label(p.ListenerNamespace)) != 0 ||
		len(validation.IsDNS1123Subdomain(p.ScaleSet)) != 0 || len(p.ScaleSet) > 63 || p.Organization == "" || len(validation.IsValidLabelValue(p.Organization)) != 0 {
		return errors.New("provide a valid organization, namespace, scale-set resource name and listener-namespace")
	}
	return nil
}

type Source struct {
	Pool       Pool
	API        string
	Kubernetes *http.Client
}

type runnerSet struct {
	Metadata metav1.ObjectMeta
	Spec     struct {
		MaxRunners *int
		MinRunners int
	}
	Status struct {
		ObservedGeneration int64
		Phase              string
	}
}

type listenerPod struct {
	Metadata metav1.ObjectMeta
	Status   struct {
		Phase      string
		Conditions []struct{ Type, Status string }
	}
}

const organizationLabel = "actions.github.com/organization"

func (s Source) Observe(ctx context.Context, now time.Time) (report.Observation, error) {
	var zero report.Observation
	unavailable := report.Observation{ObservedAt: now, Status: report.Unavailable}
	pool := s.Pool
	if err := pool.Validate(); err != nil {
		return zero, err
	}
	var set runnerSet
	path := "/apis/actions.github.com/v1alpha1/namespaces/" + pool.Namespace + "/autoscalingrunnersets/" + pool.ScaleSet
	if err := s.get(ctx, path, &set); err != nil {
		return zero, fmt.Errorf("read ARC scale set: %w", err)
	}
	m := set.Metadata
	if m.UID == "" || m.Name != pool.ScaleSet || m.Namespace != pool.Namespace || m.Labels[organizationLabel] != pool.Organization {
		return zero, errors.New("ARC scale set identity mismatch")
	}
	if m.DeletionTimestamp != nil || set.Spec.MaxRunners != nil && *set.Spec.MaxRunners == 0 {
		return unavailable, nil
	}
	if m.Generation <= 0 || m.Generation != set.Status.ObservedGeneration || set.Status.Phase != "Running" {
		return zero, errors.New("ARC has not reconciled the scale set")
	}
	if set.Spec.MaxRunners == nil || *set.Spec.MaxRunners < 0 || *set.Spec.MaxRunners > report.MaxCount {
		return zero, errors.New("configure a finite ARC maxRunners limit")
	}
	if set.Spec.MinRunners < 0 || set.Spec.MinRunners > *set.Spec.MaxRunners {
		return zero, errors.New("invalid ARC minRunners limit")
	}
	pod, err := s.findListener(ctx, pool)
	if err != nil {
		return zero, err
	}
	if pod == nil || !pod.ready() {
		return unavailable, nil
	}
	capacity, err := s.capacity(ctx, set)
	if err != nil {
		return zero, err
	}
	return report.Observation{ObservedAt: now, Status: report.Ready, Capacity: capacity}, nil
}

func (pool Pool) labels() labels.Set {
	return labels.Set{
		organizationLabel:                        pool.Organization,
		"actions.github.com/scale-set-name":      pool.ScaleSet,
		"actions.github.com/scale-set-namespace": pool.Namespace,
	}
}

func (s Source) findListener(ctx context.Context, pool Pool) (*listenerPod, error) {
	match := pool.labels()
	match["app.kubernetes.io/component"] = "runner-scale-set-listener"
	selector := match.AsSelector()
	path := "/api/v1/namespaces/" + pool.ListenerNamespace + "/pods?labelSelector=" + url.QueryEscape(selector.String()) + "&limit=10"
	var list struct {
		Metadata metav1.ListMeta
		Items    []listenerPod
	}
	if err := s.get(ctx, path, &list); err != nil {
		return nil, fmt.Errorf("discover ARC listener: %w", err)
	}
	if list.Items == nil || list.Metadata.Continue != "" {
		return nil, errors.New("incomplete ARC listener list")
	}
	var active *listenerPod
	for i := range list.Items {
		pod := &list.Items[i]
		if pod.Metadata.DeletionTimestamp != nil || pod.Status.Phase == "Failed" || pod.Status.Phase == "Succeeded" {
			continue
		}
		owner := metav1.GetControllerOf(&pod.Metadata)
		if pod.Metadata.Namespace != pool.ListenerNamespace || !selector.Matches(labels.Set(pod.Metadata.Labels)) ||
			owner == nil || owner.Kind != "AutoscalingListener" || owner.APIVersion != "actions.github.com/v1alpha1" {
			return nil, errors.New("ARC listener identity mismatch")
		}
		if active != nil {
			return nil, errors.New("multiple active ARC listeners")
		}
		active = pod
	}
	return active, nil
}

func (p listenerPod) ready() bool {
	for _, cond := range p.Status.Conditions {
		if cond.Type == "Ready" {
			return p.Status.Phase == "Running" && cond.Status == "True"
		}
	}
	return false
}

func (s Source) get(ctx context.Context, path string, dst any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(s.API, "/")+path, nil)
	if err != nil {
		return errors.New("invalid Kubernetes API endpoint")
	}
	req.Header.Set("Accept", "application/json")
	res, err := s.Kubernetes.Do(req)
	if err != nil {
		return errors.New("Kubernetes API unavailable")
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return errors.New("Kubernetes API returned HTTP " + strconv.Itoa(res.StatusCode))
	}
	const limit = 4 << 20
	b, err := io.ReadAll(io.LimitReader(res.Body, limit+1))
	if err != nil || len(b) > limit || json.Unmarshal(b, dst) != nil {
		return errors.New("invalid Kubernetes API response")
	}
	return nil
}
