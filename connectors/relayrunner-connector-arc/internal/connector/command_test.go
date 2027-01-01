package connector

import (
	"bytes"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"relayrunner.dev/connector-arc/internal/arc"
	"relayrunner.dev/connector-arc/internal/receiver"
	"relayrunner.dev/connector-arc/internal/report"
	"relayrunner.dev/connector-arc/internal/telemetry"
	"relayrunner.dev/connector-arc/internal/testfixture"
)

func kubernetes(t *testing.T, desired *atomic.Int32) arc.Source {
	t.Helper()
	api := httptest.NewTLSServer(testfixture.KubernetesHandler(t, desired, ""))
	t.Cleanup(api.Close)
	return arc.Source{Kubernetes: api.Client(), API: api.URL, Pool: arc.Pool{Organization: "acme", Namespace: "runners", ScaleSet: "linux", ListenerNamespace: "system"}}
}

func TestConnectorToReceiver(t *testing.T) {
	var assigned atomic.Int32
	source := kubernetes(t, &assigned)
	pool := receiver.New("example", "fixture", time.Now)
	server := httptest.NewTLSServer(pool)
	defer server.Close()
	file := filepath.Join(t.TempDir(), "fixture")
	if err := os.WriteFile(file, []byte("fixture\n"), 0600); err != nil {
		t.Fatal(err)
	}
	c := config{target: source.Pool,
		relay: server.URL, pool: "example", tokenFile: file, once: true}
	for _, tc := range []struct {
		assigned  int32
		available int
	}{
		{0, 6}, {3, 3}, {6, 0}, {0, 6}, {-1, 0}, {1, 5},
	} {
		assigned.Store(tc.assigned)
		err := run(t.Context(), c, source, server.Client().Transport, io.Discard, log.New(io.Discard, "", 0), telemetry.Noop())
		if (err != nil) != (tc.assigned < 0) || pool.Available(0) != tc.available {
			t.Fatalf("assigned %d, available %d, error %v", tc.assigned, pool.Available(0), err)
		}
	}
}

func TestDryRun(t *testing.T) {
	source := kubernetes(t, new(atomic.Int32))
	c := config{target: source.Pool, dryRun: true}
	var out bytes.Buffer
	if err := run(t.Context(), c, source, http.DefaultTransport, &out, log.New(io.Discard, "", 0), telemetry.Noop()); err != nil {
		t.Fatal(err)
	}
	o, err := report.Decode(out.Bytes())
	if err != nil || o.Status != report.Ready || o.Capacity.Slots != 6 || !o.SampledAt.IsZero() {
		t.Fatalf("invalid report %s", out.Bytes())
	}
}

func TestConfigRejectsUnsafeEndpoints(t *testing.T) {
	base := config{target: arc.Pool{Organization: "acme", Namespace: "runners", ScaleSet: "linux", ListenerNamespace: "system"}, relay: "https://receiver/api", tokenFile: "file", pool: "id"}
	if err := base.validate(); err != nil {
		t.Fatal(err)
	}
	for _, edit := range []func(*config){
		func(c *config) { c.pool = "../other" },
		func(c *config) { c.relay = "http://receiver" },
		func(c *config) { c.kubeContext = "local" },
		func(c *config) { c.relay = "https://user@receiver" },
		func(c *config) { c.relay = "https://receiver?x=1" },
		func(c *config) { c.tokenFile = "" },
		func(c *config) { c.target.Namespace = "" },
	} {
		c := base
		edit(&c)
		if c.validate() == nil {
			t.Error("unsafe configuration accepted")
		}
	}
}

func TestRedirectIsNotFollowed(t *testing.T) {
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/first" {
			t.Error("followed redirect")
		}
		http.Redirect(w, r, "/second", http.StatusTemporaryRedirect)
	}))
	defer server.Close()
	if send(t.Context(), client(server.Client().Transport, ""), server.URL+"/first", report.Observation{ObservedAt: time.Now(), Status: report.Unknown}) == nil {
		t.Error("accepted redirect")
	}
}

func TestMainExitCodes(t *testing.T) {
	for _, tc := range []struct {
		name    string
		args    []string
		code    int
		message string
	}{
		{"help", []string{"--help"}, 0, "Usage of relayrunner-connector-arc"},
		{"unknown option", []string{"--unknown"}, 2, "flag provided but not defined"},
		{"missing value", []string{"--scale-set"}, 2, "flag needs an argument"},
		{"positional argument", []string{"unexpected"}, 1, "unexpected positional arguments"},
		{"missing configuration", nil, 1, "provide a valid organization"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var stdout, stderr bytes.Buffer
			got := Main(tc.args, &stdout, &stderr)
			if got != tc.code || stdout.Len() != 0 || !strings.Contains(stderr.String(), tc.message) {
				t.Fatalf("code %d, stdout %q, stderr %q", got, stdout.String(), stderr.String())
			}
		})
	}
}
