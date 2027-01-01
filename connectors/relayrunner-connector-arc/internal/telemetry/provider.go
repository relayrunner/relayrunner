package telemetry

import (
	"context"
	"errors"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/exporters/otlp/otlplog/otlploghttp"
	"go.opentelemetry.io/otel/exporters/otlp/otlpmetric/otlpmetrichttp"
	"go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracehttp"
	"go.opentelemetry.io/otel/log"
	lognoop "go.opentelemetry.io/otel/log/noop"
	"go.opentelemetry.io/otel/metric"
	metricnoop "go.opentelemetry.io/otel/metric/noop"
	sdklog "go.opentelemetry.io/otel/sdk/log"
	sdkmetric "go.opentelemetry.io/otel/sdk/metric"
	"go.opentelemetry.io/otel/sdk/metric/metricdata"
	"go.opentelemetry.io/otel/sdk/resource"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/trace"
	tracenoop "go.opentelemetry.io/otel/trace/noop"
	"golang.org/x/net/http/httpguts"
)

const name = "relayrunner-connector-arc"

type Providers struct {
	Tracer   trace.Tracer
	Meter    metric.Meter
	Logger   log.Logger
	shutdown func(context.Context) error
}

func Noop() *Providers {
	return &Providers{
		Tracer: tracenoop.NewTracerProvider().Tracer(name),
		Meter:  metricnoop.NewMeterProvider().Meter(name),
		Logger: lognoop.NewLoggerProvider().Logger(name),
	}
}

func (p *Providers) Shutdown(ctx context.Context) error {
	if p.shutdown == nil {
		return nil
	}
	return p.shutdown(ctx)
}

func New(ctx context.Context) (*Providers, error) {
	endpoint := os.Getenv("OTEL_EXPORTER_OTLP_ENDPOINT")
	if endpoint == "" || strings.EqualFold(os.Getenv("OTEL_SDK_DISABLED"), "true") {
		return Noop(), nil
	}
	base, err := collectorURL(endpoint)
	if err != nil {
		return nil, err
	}
	if err := checkExportConfig(); err != nil {
		return nil, err
	}
	res, err := resource.New(ctx, resource.WithAttributes(attribute.String("service.name", name)), resource.WithFromEnv())
	if err != nil {
		return nil, errors.New("invalid telemetry resource attributes")
	}
	client := &http.Client{
		Timeout:       3 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	spans, err := otlptracehttp.New(ctx,
		otlptracehttp.WithEndpointURL(base.JoinPath("v1/traces").String()),
		otlptracehttp.WithHTTPClient(client), otlptracehttp.WithRetry(otlptracehttp.RetryConfig{}),
		otlptracehttp.WithEncoding(otlptracehttp.EncodingProtobuf))
	if err != nil {
		return nil, errors.New("cannot initialize trace exporter")
	}
	metrics, err := otlpmetrichttp.New(ctx,
		otlpmetrichttp.WithEndpointURL(base.JoinPath("v1/metrics").String()),
		otlpmetrichttp.WithHTTPClient(client), otlpmetrichttp.WithRetry(otlpmetrichttp.RetryConfig{}))
	if err != nil {
		_ = spans.Shutdown(ctx)
		return nil, errors.New("cannot initialize metric exporter")
	}
	logs, err := otlploghttp.New(ctx,
		otlploghttp.WithEndpointURL(base.JoinPath("v1/logs").String()),
		otlploghttp.WithHTTPClient(client), otlploghttp.WithRetry(otlploghttp.RetryConfig{}))
	if err != nil {
		_ = spans.Shutdown(ctx)
		_ = metrics.Shutdown(ctx)
		return nil, errors.New("cannot initialize log exporter")
	}

	tp := sdktrace.NewTracerProvider(sdktrace.WithResource(res), sdktrace.WithBatcher(spanExporter{spans}))
	mp := sdkmetric.NewMeterProvider(sdkmetric.WithResource(res), sdkmetric.WithReader(sdkmetric.NewPeriodicReader(metricExporter{metrics})))
	lp := sdklog.NewLoggerProvider(sdklog.WithResource(res), sdklog.WithProcessor(sdklog.NewBatchProcessor(logExporter{logs})))
	return &Providers{
		Tracer: tp.Tracer(name),
		Meter:  mp.Meter(name),
		Logger: lp.Logger(name),
		shutdown: func(ctx context.Context) error {
			return errors.Join(tp.Shutdown(ctx), mp.Shutdown(ctx), lp.Shutdown(ctx))
		},
	}, nil
}

func collectorURL(raw string) (*url.URL, error) {
	invalid := errors.New("invalid OTLP collector URL")
	u, err := url.Parse(raw)
	if err != nil || u.Hostname() == "" || u.User != nil || strings.ContainsAny(raw, "?#") || strings.HasSuffix(u.Host, ":") {
		return nil, invalid
	}
	if port := u.Port(); port != "" {
		if n, err := strconv.ParseUint(port, 10, 16); err != nil || n == 0 {
			return nil, invalid
		}
	}
	ip, _ := netip.ParseAddr(u.Hostname())
	local := ip.IsLoopback() || strings.EqualFold(u.Hostname(), "localhost")
	if u.Scheme != "https" && !(u.Scheme == "http" && local) {
		return nil, invalid
	}
	return u, nil
}

// The SDK parses environment variables before applying options and logs malformed values.
func checkExportConfig() error {
	for _, signal := range []string{"", "TRACES_", "METRICS_", "LOGS_"} {
		prefix := "OTEL_EXPORTER_OTLP_" + signal
		if signal != "" && os.Getenv(prefix+"ENDPOINT") != "" {
			return errors.New("use a shared OTLP collector URL")
		}
		headers := os.Getenv(prefix + "HEADERS")
		if headers == "" {
			continue
		}
		for pair := range strings.SplitSeq(headers, ",") {
			key, value, ok := strings.Cut(pair, "=")
			decoded, err := url.PathUnescape(value)
			if !ok || !httpguts.ValidHeaderFieldName(strings.TrimSpace(key)) || err != nil || !httpguts.ValidHeaderFieldValue(decoded) {
				return errors.New("invalid OTLP headers")
			}
		}
	}
	return nil
}

// Collector failures can include the endpoint and response body. Redact them
// before the asynchronous SDK processors pass them to the global error handler.
type spanExporter struct{ sdktrace.SpanExporter }
type metricExporter struct{ sdkmetric.Exporter }
type logExporter struct{ sdklog.Exporter }

func (e spanExporter) ExportSpans(ctx context.Context, spans []sdktrace.ReadOnlySpan) error {
	if e.SpanExporter.ExportSpans(ctx, spans) != nil {
		return errors.New("trace export failed")
	}
	return nil
}

func (e metricExporter) Export(ctx context.Context, metrics *metricdata.ResourceMetrics) error {
	if e.Exporter.Export(ctx, metrics) != nil {
		return errors.New("metric export failed")
	}
	return nil
}

func (e logExporter) Export(ctx context.Context, records []sdklog.Record) error {
	if e.Exporter.Export(ctx, records) != nil {
		return errors.New("log export failed")
	}
	return nil
}
