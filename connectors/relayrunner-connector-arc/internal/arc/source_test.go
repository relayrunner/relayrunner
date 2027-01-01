package arc

import (
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"relayrunner.dev/connector-arc/internal/report"
)

const runnerSetJSON = `{
  "apiVersion":"actions.github.com/v1alpha1","kind":"AutoscalingRunnerSet",
  "metadata":{"name":"linux-build","namespace":"arc-runners","uid":"set-uid","generation":3,
    "labels":{"actions.github.com/organization":"example","actions.github.com/scale-set-name":"linux-build","actions.github.com/scale-set-namespace":"arc-runners"}},
  "spec":{"maxRunners":6,"minRunners":0},
  "status":{"observedGeneration":3,"phase":"Running"}
}`

const listenerPodJSON = `{
  "apiVersion":"v1","kind":"Pod",
  "metadata":{"name":"linux-build-abc-listener","namespace":"arc-system",
    "ownerReferences":[{"apiVersion":"actions.github.com/v1alpha1","kind":"AutoscalingListener","name":"linux-build-abc-listener","controller":true,"uid":"listener-uid"}],
    "labels":{"app.kubernetes.io/component":"runner-scale-set-listener","actions.github.com/scale-set-name":"linux-build",
              "actions.github.com/scale-set-namespace":"arc-runners","actions.github.com/organization":"example"}},
  "status":{"phase":"Running","conditions":[{"type":"Ready","status":"True"}]}
}`

const ephemeralSetJSON = `{
  "apiVersion":"actions.github.com/v1alpha1","kind":"EphemeralRunnerSet",
  "metadata":{"name":"linux-build","namespace":"arc-runners","uid":"ers-uid",
    "ownerReferences":[{"apiVersion":"actions.github.com/v1alpha1","kind":"AutoscalingRunnerSet","name":"linux-build","controller":true,"uid":"set-uid"}],
    "labels":{"actions.github.com/organization":"example","actions.github.com/scale-set-name":"linux-build","actions.github.com/scale-set-namespace":"arc-runners"}},
  "spec":{},
  "status":{"phase":"Running"}
}`

type clusterFixture struct {
	set, pods, ephemeralSet, runners string
	nextRunners                      string
	forbidden, paged                 bool
}

func cluster() clusterFixture {
	return clusterFixture{set: runnerSetJSON, pods: listenerPodJSON, ephemeralSet: ephemeralSetJSON}
}

func (f clusterFixture) observe(t *testing.T) (report.Observation, error) {
	t.Helper()
	const resources = "/apis/actions.github.com/v1alpha1/namespaces/arc-runners/"
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			t.Errorf("unexpected Kubernetes API method %q", r.Method)
		}
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case resources + "autoscalingrunnersets/linux-build":
			io.WriteString(w, f.set)
		case resources + "ephemeralrunnersets/linux-build":
			io.WriteString(w, f.ephemeralSet)
		case resources + "ephemeralrunners":
			checkSelectors(t, r)
			items, next := f.runners, ""
			if f.nextRunners != "" {
				switch r.URL.Query().Get("continue") {
				case "":
					next = "cursor+/="
				case "cursor+/=":
					items = f.nextRunners
				default:
					t.Error("invalid continuation token")
					http.Error(w, "bad cursor", http.StatusBadRequest)
					return
				}
			}
			fmt.Fprintf(w, `{"apiVersion":"actions.github.com/v1alpha1","kind":"EphemeralRunnerList","metadata":{"continue":%q},"items":[%s]}`, next, items)
		case "/api/v1/namespaces/arc-system/pods":
			if f.forbidden {
				http.Error(w, "private response", http.StatusForbidden)
				return
			}
			checkSelectors(t, r, "app.kubernetes.io/component=runner-scale-set-listener")
			next := ""
			if f.paged {
				next = "more"
			}
			fmt.Fprintf(w, `{"apiVersion":"v1","kind":"PodList","metadata":{"continue":%q},"items":[%s]}`, next, f.pods)
		default:
			t.Errorf("unexpected Kubernetes API path %q", r.URL.Path)
			http.NotFound(w, r)
		}
	}))
	defer api.Close()
	src := Source{
		API: api.URL, Kubernetes: api.Client(),
		Pool: Pool{Namespace: "arc-runners", ListenerNamespace: "arc-system", Organization: "example", ScaleSet: "linux-build"},
	}
	now := time.Date(2026, time.January, 2, 12, 0, 0, 0, time.UTC)
	o, err := src.Observe(t.Context(), now)
	if err == nil && (!o.ObservedAt.Equal(now) || o.Validate() != nil) {
		t.Fatalf("invalid observation %+v", o)
	}
	return o, err
}

func checkSelectors(t *testing.T, r *http.Request, required ...string) {
	t.Helper()
	query := r.URL.Query()
	selector := strings.Split(query.Get("labelSelector"), ",")
	required = append(required,
		"actions.github.com/organization=example",
		"actions.github.com/scale-set-name=linux-build",
		"actions.github.com/scale-set-namespace=arc-runners",
	)
	slices.Sort(selector)
	slices.Sort(required)
	if len(query["labelSelector"]) != 1 || query.Has("fieldSelector") || !slices.Equal(selector, required) {
		t.Errorf("unexpected selectors on %s, want %v, got %v", r.URL.Path, required, query)
	}
}

func TestInvalidPoolIdentity(t *testing.T) {
	for _, change := range []func(*Pool){
		func(p *Pool) { p.Namespace = "../other" },
		func(p *Pool) { p.ListenerNamespace = "" },
		func(p *Pool) { p.ScaleSet = strings.Repeat("a", 64) },
		func(p *Pool) { p.Organization = "example,another" },
	} {
		p := Pool{Namespace: "arc-runners", ListenerNamespace: "arc-system", Organization: "example", ScaleSet: "linux-build"}
		change(&p)
		if p.Validate() == nil {
			t.Errorf("unexpectedly accepted %+v", p)
		}
	}
}

func TestColdScaleSet(t *testing.T) {
	for _, override := range []string{"", "custom-linux"} {
		f := cluster()
		f.set = strings.Replace(f.set, `"maxRunners":6`, `"runnerScaleSetName":"`+override+`","maxRunners":6`, 1)
		o, err := f.observe(t)
		if err != nil || o.Status != report.Ready || o.Capacity == nil || *o.Capacity != (report.Capacity{Slots: 6}) {
			t.Fatalf("override %q, observation = %+v, error = %v", override, o, err)
		}
	}
}

func TestListenerRollout(t *testing.T) {
	f := cluster()
	retired := strings.ReplaceAll(f.pods, "-abc-", "-old-")
	retired = strings.Replace(retired, `"metadata":{`, `"metadata":{"deletionTimestamp":"2026-01-01T12:00:00Z",`, 1)
	f.pods = retired + "," + f.pods
	if o, err := f.observe(t); err != nil || o.Status != report.Ready {
		t.Fatalf("observation = %+v, error = %v", o, err)
	}
}

func TestNoUsableListener(t *testing.T) {
	for name, change := range map[string]func(*clusterFixture){
		"drained":                func(f *clusterFixture) { f.set = strings.Replace(f.set, `"maxRunners":6`, `"maxRunners":0`, 1) },
		"no pod":                 func(f *clusterFixture) { f.pods = "" },
		"pod not ready":          func(f *clusterFixture) { f.pods = strings.Replace(f.pods, "True", "False", 1) },
		"no readiness condition": func(f *clusterFixture) { f.pods = strings.Replace(f.pods, "Ready", "Initialized", 1) },
		"failed pod":             func(f *clusterFixture) { f.pods = strings.Replace(f.pods, "Running", "Failed", 1) },
	} {
		t.Run(name, func(t *testing.T) {
			f := cluster()
			change(&f)
			o, err := f.observe(t)
			if err != nil || o.Status != report.Unavailable || o.Capacity != nil {
				t.Fatalf("observation = %+v, error = %v", o, err)
			}
		})
	}
}

func TestARCDiscoveryFailsClosed(t *testing.T) {
	for name, change := range map[string]func(*clusterFixture){
		"forbidden":              func(f *clusterFixture) { f.forbidden = true },
		"incomplete list":        func(f *clusterFixture) { f.paged = true },
		"malformed set":          func(f *clusterFixture) { f.set = "invalid" },
		"pending reconciliation": func(f *clusterFixture) { f.set = strings.Replace(f.set, "Running", "Pending", 1) },
		"stale status": func(f *clusterFixture) {
			f.set = strings.Replace(f.set, `"observedGeneration":3`, `"observedGeneration":2`, 1)
		},
		"no ceiling":             func(f *clusterFixture) { f.set = strings.Replace(f.set, `"maxRunners":6,`, "", 1) },
		"invalid minimum":        func(f *clusterFixture) { f.set = strings.Replace(f.set, `"minRunners":0`, `"minRunners":7`, 1) },
		"wrong organization":     func(f *clusterFixture) { f.set = strings.Replace(f.set, "example", "another", 1) },
		"two listeners":          func(f *clusterFixture) { f.pods += "," + strings.ReplaceAll(f.pods, "-abc-", "-xyz-") },
		"wrong pod namespace":    func(f *clusterFixture) { f.pods = strings.Replace(f.pods, "arc-system", "another", 1) },
		"wrong pool":             func(f *clusterFixture) { f.pods = strings.ReplaceAll(f.pods, "linux-build", "different") },
		"wrong owner":            func(f *clusterFixture) { f.pods = strings.Replace(f.pods, "AutoscalingListener", "Other", 1) },
		"missing scale set UID":  func(f *clusterFixture) { f.set = strings.Replace(f.set, `"uid":"set-uid",`, "", 1) },
		"missing runner set UID": func(f *clusterFixture) { f.ephemeralSet = strings.Replace(f.ephemeralSet, `"uid":"ers-uid",`, "", 1) },
		"replaced scale set":     func(f *clusterFixture) { f.ephemeralSet = strings.Replace(f.ephemeralSet, "set-uid", "previous", 1) },
		"wrong runner set owner": func(f *clusterFixture) {
			f.ephemeralSet = strings.Replace(f.ephemeralSet, "AutoscalingRunnerSet", "Other", 1)
		},
		"malformed runner set": func(f *clusterFixture) { f.ephemeralSet = "invalid" },
	} {
		t.Run(name, func(t *testing.T) {
			f := cluster()
			change(&f)
			o, err := f.observe(t)
			if err == nil || o.Status == report.Ready || o.Capacity != nil || strings.Contains(err.Error(), "private response") {
				t.Fatalf("unexpected result %+v %v", o, err)
			}
		})
	}
}
