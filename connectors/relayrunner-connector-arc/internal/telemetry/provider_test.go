package telemetry

import (
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
)

func TestDisabled(t *testing.T) {
	for _, tc := range []struct{ endpoint, disabled string }{{"", ""}, {"http://invalid", "TRUE"}} {
		t.Setenv("OTEL_EXPORTER_OTLP_ENDPOINT", tc.endpoint)
		t.Setenv("OTEL_SDK_DISABLED", tc.disabled)
		p, err := New(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		_, span := p.Tracer.Start(t.Context(), "disabled")
		span.End()
		if span.SpanContext().IsValid() || p.Shutdown(t.Context()) != nil {
			t.Error("expected a no-op provider")
		}
	}
}

func TestCollectorURL(t *testing.T) {
	for _, raw := range []string{"https://collector/prefix", "http://localhost:4318", "http://127.0.0.1", "http://[::1]"} {
		if _, err := collectorURL(raw); err != nil {
			t.Errorf("expected %s to be accepted", raw)
		}
	}
	for _, raw := range []string{
		"http://localhost.invalid", "http://10.0.0.1", "https://:4318", "https://collector:65536",
		"ftp://localhost", "https://user@collector", "https://collector?x=1", "https://collector#frag",
	} {
		if _, err := collectorURL(raw); err == nil {
			t.Errorf("expected %s to be rejected", raw)
		}
	}
}

func configureCollector(t *testing.T, endpoint string) {
	t.Helper()
	for _, pair := range os.Environ() {
		key, _, _ := strings.Cut(pair, "=")
		if strings.HasPrefix(key, "OTEL_") {
			t.Setenv(key, "")
		}
	}
	t.Setenv("OTEL_EXPORTER_OTLP_ENDPOINT", endpoint)
}

func TestRejectUnsafeOverrides(t *testing.T) {
	configureCollector(t, "https://collector.invalid")
	for key, value := range map[string]string{
		"TRACES_ENDPOINT":  "http://invalid",
		"LOGS_ENDPOINT":    "http://invalid",
		"METRICS_ENDPOINT": "http://invalid",
		"HEADERS":          "missing-equals",
		"LOGS_HEADERS":     "field=invalid%xz",
	} {
		t.Run(key, func(t *testing.T) {
			t.Setenv("OTEL_EXPORTER_OTLP_"+key, value)
			if p, err := New(t.Context()); err == nil {
				_ = p.Shutdown(t.Context())
				t.Fatal("unsafe configuration accepted")
			} else if strings.Contains(err.Error(), value) {
				t.Fatal("configuration error disclosed input")
			}
		})
	}
}

func TestCollectorRedirect(t *testing.T) {
	var requests atomic.Int32
	collector := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		if r.URL.Path != "/prefix/v1/metrics" {
			t.Error("unexpected request path")
			return
		}
		w.Header().Set("Location", "/redirect")
		http.Error(w, "response detail", http.StatusTemporaryRedirect)
	}))
	defer collector.Close()
	configureCollector(t, collector.URL+"/prefix/")
	p, err := New(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	count, err := p.Meter.Int64Counter("reports")
	if err != nil {
		t.Fatal(err)
	}
	count.Add(t.Context(), 1)
	err = p.Shutdown(t.Context())
	if requests.Load() != 1 || err == nil || strings.Contains(err.Error(), "response detail") || strings.Contains(err.Error(), collector.URL) {
		t.Fatal("expected one export and a redacted failure")
	}
}
