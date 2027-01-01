package integration_test

import (
	"bytes"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"

	logs "go.opentelemetry.io/proto/otlp/collector/logs/v1"
	metrics "go.opentelemetry.io/proto/otlp/collector/metrics/v1"
	traces "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	logpb "go.opentelemetry.io/proto/otlp/logs/v1"
	tracepb "go.opentelemetry.io/proto/otlp/trace/v1"
	"google.golang.org/protobuf/proto"

	"relayrunner.dev/connector-arc/internal/arc"
	"relayrunner.dev/connector-arc/internal/report"
	"relayrunner.dev/connector-arc/internal/testfixture"
)

type exports struct {
	mu      sync.Mutex
	traces  traces.ExportTraceServiceRequest
	metrics metrics.ExportMetricsServiceRequest
	logs    logs.ExportLogsServiceRequest
}

func (e *exports) collector(t *testing.T) http.Handler {
	t.Helper()
	paths := map[string]proto.Message{
		"/v1/traces":  &e.traces,
		"/v1/metrics": &e.metrics,
		"/v1/logs":    &e.logs,
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		target := paths[r.URL.Path]
		if target == nil || r.Method != http.MethodPost || r.Header.Get("Content-Type") != "application/x-protobuf" || r.Header.Get("Authorization") != "" {
			t.Error("unexpected OTLP request or credentials")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 1<<20))
		payload := bytes.ToLower(raw)
		for _, forbidden := range []string{"cluster-fixture", "pool-fixture", "authorization", "bearer ", "acme", "example"} {
			if bytes.Contains(payload, []byte(forbidden)) {
				t.Error("OTLP payload disclosed a credential or pool identity")
			}
		}
		e.mu.Lock()
		defer e.mu.Unlock()
		if err != nil || (proto.UnmarshalOptions{Merge: true}).Unmarshal(raw, target) != nil {
			t.Error("invalid OTLP protobuf")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/x-protobuf")
		w.WriteHeader(http.StatusOK)
	})
}

func TestDockerTelemetry(t *testing.T) {
	image := localImage(t)
	target := arc.Pool{Organization: "acme", Namespace: "runners", ListenerNamespace: "system", ScaleSet: "linux"}
	for _, tc := range []struct {
		name      string
		replicas  int32
		untrusted bool
	}{
		{"reported", 3, false},
		{"forbidden", -1, false},
		{"untrusted-receiver", 3, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var got exports
			collector := httptest.NewServer(got.collector(t))
			defer collector.Close()
			image := image
			image.otlpEndpoint = collector.URL
			var desired atomic.Int32
			desired.Store(tc.replicas)
			result := image.run(t, target, testfixture.KubernetesHandler(t, &desired, "Bearer cluster-fixture"), tc.untrusted)
			failedRead := tc.replicas < 0
			status := report.Ready
			if failedRead {
				status = report.Unknown
			}
			if (result.err != nil) != (failedRead || tc.untrusted) {
				t.Fatal("unexpected connector exit status")
			}
			if tc.untrusted {
				if result.handshakes.Load() == 0 || result.submitted.Load() != 0 {
					t.Fatal("expected failed TLS delivery")
				}
			} else if o := result.observation.Load(); result.accepted.Load() != 1 || o == nil || o.Status != status {
				t.Fatal("expected one accepted observation with requested status")
			}
			got.check(t, status, tc.untrusted)
		})
	}
}

func (e *exports) check(t *testing.T, status report.Status, failedSend bool) {
	t.Helper()
	e.mu.Lock()
	defer e.mu.Unlock()
	spans := map[string]*tracepb.Span{}
	for _, res := range e.traces.ResourceSpans {
		for _, scope := range res.ScopeSpans {
			for _, span := range scope.Spans {
				spans[span.Name] = span
			}
		}
	}
	failedRead := status == report.Unknown
	root := spans["report pool status"]
	if root == nil || len(root.TraceId) != 16 || len(root.SpanId) != 8 || len(root.ParentSpanId) != 0 {
		t.Fatal("missing root report span")
	}
	for name, failed := range map[string]bool{
		"report pool status":  failedRead || failedSend,
		"observe runner pool": failedRead,
		"send pool status":    failedSend,
	} {
		span := spans[name]
		if span == nil || span.Kind != tracepb.Span_SPAN_KIND_INTERNAL {
			t.Errorf("missing internal span %s", name)
			continue
		}
		if !bytes.Equal(root.TraceId, span.TraceId) || (span != root && !bytes.Equal(root.SpanId, span.ParentSpanId)) {
			t.Errorf("invalid trace relationship for %s", name)
		}
		if (span.Status.GetCode() == tracepb.Status_STATUS_CODE_ERROR) != failed {
			t.Errorf("unexpected error status for %s", name)
		}
	}
	counts := map[string]int64{}
	var observed string
	for _, a := range root.Attributes {
		if a.Key == "relayrunner.pool.status" {
			observed = a.Value.GetStringValue()
		}
		counts[a.Key] = a.Value.GetIntValue()
	}
	if observed != string(status) {
		t.Error("unexpected pool status attribute")
	}
	for field, want := range map[string]int64{"slots": 6, "assigned": 3, "running": 0} {
		value, ok := counts["relayrunner.pool."+field]
		if ok == failedRead || (ok && value != want) {
			t.Errorf("unexpected %s attribute", field)
		}
	}
	e.checkMetrics(t)
	e.checkLog(t, root, failedRead || failedSend)
}

func (e *exports) checkMetrics(t *testing.T) {
	t.Helper()
	var reports, duration bool
	for _, res := range e.metrics.ResourceMetrics {
		for _, scope := range res.ScopeMetrics {
			for _, m := range scope.Metrics {
				switch m.Name {
				case "relayrunner.pool.reports":
					for _, p := range m.GetSum().GetDataPoints() {
						reports = reports || m.GetSum().IsMonotonic && p.GetAsInt() == 1
					}
				case "relayrunner.pool.report.duration":
					for _, p := range m.GetHistogram().GetDataPoints() {
						duration = duration || p.Count == 1
					}
				}
			}
		}
	}
	if !reports || !duration {
		t.Error("missing report counter or duration histogram")
	}
}

func (e *exports) checkLog(t *testing.T, root *tracepb.Span, failed bool) {
	t.Helper()
	severity := logpb.SeverityNumber_SEVERITY_NUMBER_INFO
	if failed {
		severity = logpb.SeverityNumber_SEVERITY_NUMBER_ERROR
	}
	for _, res := range e.logs.ResourceLogs {
		for _, scope := range res.ScopeLogs {
			for _, record := range scope.LogRecords {
				if record.SeverityNumber == severity && bytes.Equal(record.TraceId, root.TraceId) && bytes.Equal(record.SpanId, root.SpanId) {
					return
				}
			}
		}
	}
	t.Error("missing log correlated with the report span")
}
