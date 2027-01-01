package arc

import (
	"context"
	"errors"
	"fmt"
	"net/url"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/labels"

	"relayrunner.dev/connector-arc/internal/report"
)

type ephemeralSet struct {
	Metadata metav1.ObjectMeta
	Spec     *struct {
		Replicas           int
		ActionableRevision int64
	}
	Status struct {
		Phase                     string
		AppliedActionableRevision int64
	}
}

type runner struct {
	Metadata metav1.ObjectMeta
	Status   struct {
		Phase string
		Ready bool
		JobID string
	}
}

func controlledBy(child, parent metav1.ObjectMeta, kind string) bool {
	owner := metav1.GetControllerOf(&child)
	return owner != nil && owner.APIVersion == "actions.github.com/v1alpha1" && owner.Kind == kind &&
		child.Namespace == parent.Namespace && owner.Name == parent.Name && parent.UID != "" && owner.UID == parent.UID
}

func (s Source) capacity(ctx context.Context, set runnerSet) (*report.Capacity, error) {
	base := "/apis/actions.github.com/v1alpha1/namespaces/" + s.Pool.Namespace
	var workers ephemeralSet
	if err := s.get(ctx, base+"/ephemeralrunnersets/"+s.Pool.ScaleSet, &workers); err != nil {
		return nil, fmt.Errorf("read ephemeral runner set: %w", err)
	}
	m := workers.Metadata
	if m.Name != set.Metadata.Name || m.UID == "" || !controlledBy(m, set.Metadata, "AutoscalingRunnerSet") {
		return nil, errors.New("ephemeral runner set identity mismatch")
	}
	if m.DeletionTimestamp != nil || workers.Status.Phase != "Running" || workers.Spec == nil ||
		workers.Spec.Replicas < 0 || workers.Spec.Replicas > report.MaxCount ||
		workers.Status.AppliedActionableRevision != workers.Spec.ActionableRevision {
		return nil, errors.New("ephemeral runner set is not reconciled")
	}

	selector := s.Pool.labels().AsSelector()
	path := base + "/ephemeralrunners?limit=100&labelSelector=" + url.QueryEscape(selector.String())
	var counts occupancy
	for page := path; page != ""; {
		var list struct {
			Metadata metav1.ListMeta
			Items    []runner
		}
		if err := s.get(ctx, page, &list); err != nil {
			return nil, fmt.Errorf("list ephemeral runners: %w", err)
		}
		if list.Items == nil {
			return nil, errors.New("missing ephemeral runner list")
		}
		for _, r := range list.Items {
			if !selector.Matches(labels.Set(r.Metadata.Labels)) || !controlledBy(r.Metadata, m, "EphemeralRunnerSet") {
				return nil, errors.New("ephemeral runner identity mismatch")
			}
			if err := counts.add(r); err != nil {
				return nil, err
			}
		}
		page = ""
		if list.Metadata.Continue != "" {
			page = path + "&continue=" + url.QueryEscape(list.Metadata.Continue)
		}
	}
	return counts.capacity(*set.Spec.MaxRunners, set.Spec.MinRunners, workers.Spec.Replicas), nil
}

type occupancy struct {
	running, bound, idle int
}

func (c *occupancy) add(r runner) error {
	switch r.Status.Phase {
	case "Succeeded":
		return nil
	case "Running":
		c.running++
		c.bound++
	case "Pending", "":
		if r.Status.JobID != "" {
			c.bound++
		} else if r.Status.Ready && r.Metadata.DeletionTimestamp == nil {
			c.idle++
		}
	default:
		return errors.New("unhealthy or unknown ephemeral runner phase")
	}
	return nil
}

func (c occupancy) capacity(slots, minimum, desired int) *report.Capacity {
	// ARC includes warm workers in its target. Discount only confirmed idle
	// workers up to the configured minimum, keeping starting jobs accounted for.
	assigned := max(c.bound, desired-min(c.idle, minimum))
	return &report.Capacity{Slots: slots, Assigned: assigned, Running: c.running}
}
