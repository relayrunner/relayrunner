package integration_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"

	"relayrunner.dev/connector-arc/internal/arc"
	"relayrunner.dev/connector-arc/internal/report"
)

// The host performs a normal read-only observation before starting Docker.
// The image can only read the filtered responses, never call the real API.
func TestDockerCluster(t *testing.T) {
	kubeContext := os.Getenv("RELAYRUNNER_CONNECTOR_ARC_CONTEXT")
	if kubeContext == "" {
		t.Skip("set RELAYRUNNER_CONNECTOR_ARC_CONTEXT for a cluster snapshot test")
	}
	image := localImage(t)
	target := arc.Pool{
		Organization:      os.Getenv("RELAYRUNNER_CONNECTOR_ARC_ORGANIZATION"),
		Namespace:         os.Getenv("RELAYRUNNER_CONNECTOR_ARC_NAMESPACE"),
		ListenerNamespace: os.Getenv("RELAYRUNNER_CONNECTOR_ARC_LISTENER_NAMESPACE"),
		ScaleSet:          os.Getenv("RELAYRUNNER_CONNECTOR_ARC_SCALE_SET"),
	}
	if err := target.Validate(); err != nil {
		t.Fatal(err)
	}
	source, err := arc.NewSource(target, kubeContext)
	if err != nil {
		t.Fatal(err)
	}
	want, snapshot := capture(t, source)
	result := image.run(t, target, snapshot, false)
	got := result.observation.Load()
	if result.err != nil || result.accepted.Load() != 1 || got == nil {
		t.Fatalf("expected one accepted report, got %d, Docker error %v", result.accepted.Load(), result.err)
	}
	if got.Status != want.Status || !reflect.DeepEqual(got.Capacity, want.Capacity) {
		t.Fatal("image observation differs from the host observation")
	}
	var counts report.Capacity
	if got.Capacity != nil {
		counts = *got.Capacity
	}
	free := result.pool.Available(0)
	if free != max(0, counts.Slots-counts.Assigned) {
		t.Fatal("unexpected receiver availability")
	}
	t.Logf("HTTP 204 status=%s slots=%d assigned=%d running=%d held=0 available=%d", got.Status, counts.Slots, counts.Assigned, counts.Running, free)
}

type snapshot map[string][]byte

func (s snapshot) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	body, ok := s[r.RequestURI]
	if !ok || r.Method != http.MethodGet || r.Header.Get("Authorization") != "Bearer cluster-fixture" {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Write(body)
}

type snapshotTransport func(*http.Request) (*http.Response, error)

func (f snapshotTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func capture(t *testing.T, source arc.Source) (report.Observation, snapshot) {
	t.Helper()
	base, err := url.Parse(source.API)
	if err != nil {
		t.Fatal("invalid API URL")
	}
	records := snapshot{}
	client := *source.Kubernetes
	transport := client.Transport
	if transport == nil {
		transport = http.DefaultTransport
	}
	client.Transport = snapshotTransport(func(r *http.Request) (*http.Response, error) {
		if r.Method != http.MethodGet {
			return nil, errors.New("unexpected API method")
		}
		res, err := transport.RoundTrip(r)
		if err != nil || res.StatusCode != http.StatusOK {
			return res, err
		}
		defer res.Body.Close()
		raw, err := io.ReadAll(io.LimitReader(res.Body, (4<<20)+1))
		if err != nil {
			return nil, err
		}
		var record snapshotResource
		if err := json.Unmarshal(raw, &record); err != nil {
			return nil, err
		}
		if record.Metadata.Continue != "" {
			return nil, errors.New("snapshot requires a single page per list")
		}
		for i := range record.Items {
			if record.Items[i].Status.JobID != "" {
				record.Items[i].Status.JobID = "assigned"
			}
		}
		data, err := json.Marshal(record)
		if err != nil {
			return nil, err
		}
		records[strings.TrimPrefix(r.URL.RequestURI(), strings.TrimRight(base.EscapedPath(), "/"))] = data
		res.Body = io.NopCloser(bytes.NewReader(raw))
		return res, nil
	})
	source.Kubernetes = &client
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	o, err := source.Observe(ctx, time.Now().UTC())
	if err != nil {
		t.Fatal(err)
	}
	return o, records
}

// Allow-list only the fields used by pool selection and occupancy. In particular,
// pod templates, environment, annotations and job details must never be replayed.
type snapshotResource struct {
	Items    []snapshotResource
	Metadata struct {
		Name, Namespace, UID, Continue string
		Generation                     int64
		DeletionTimestamp              *time.Time
		Labels                         struct {
			Organization string `json:"actions.github.com/organization"`
			ScaleSet     string `json:"actions.github.com/scale-set-name"`
			Namespace    string `json:"actions.github.com/scale-set-namespace"`
			Component    string `json:"app.kubernetes.io/component"`
		}
		OwnerReferences []struct {
			Name, UID, Kind, APIVersion string
			Controller                  bool
		}
	}
	Spec *struct {
		MaxRunners                               *int
		MinRunners, Replicas, ActionableRevision int64
	}
	Status struct {
		Phase, JobID                                  string
		Ready                                         bool
		ObservedGeneration, AppliedActionableRevision int64
		Conditions                                    []struct{ Type, Status string }
	}
}
