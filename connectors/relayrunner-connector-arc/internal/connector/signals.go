package connector

import (
	"context"
	"log"
	"time"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	otellog "go.opentelemetry.io/otel/log"
	"go.opentelemetry.io/otel/metric"
	"go.opentelemetry.io/otel/trace"

	"relayrunner.dev/connector-arc/internal/report"
	"relayrunner.dev/connector-arc/internal/telemetry"
)

type signals struct {
	*telemetry.Providers
	reports  metric.Int64Counter
	duration metric.Float64Histogram
}

func newSignals(p *telemetry.Providers, logger *log.Logger) signals {
	count, countErr := p.Meter.Int64Counter("relayrunner.pool.reports", metric.WithUnit("{report}"))
	duration, durationErr := p.Meter.Float64Histogram("relayrunner.pool.report.duration", metric.WithUnit("s"),
		metric.WithExplicitBucketBoundaries(.005, .01, .025, .05, .1, .25, .5, 1, 2.5, 5, 10, 20, 30))
	if countErr != nil || durationErr != nil {
		logger.Print("could not initialize pool reporting metrics")
	}
	return signals{Providers: p, reports: count, duration: duration}
}

func failureStage(observeErr, sendErr error) string {
	switch {
	case observeErr != nil && sendErr != nil:
		return "observe_and_send"
	case observeErr != nil:
		return "observe"
	case sendErr != nil:
		return "send"
	default:
		return ""
	}
}

func markFailed(span trace.Span, stage string) {
	span.SetStatus(codes.Error, stage)
	span.SetAttributes(attribute.String("error.type", stage))
}

func (s signals) record(ctx context.Context, span trace.Span, obs report.Observation, failure string, elapsed time.Duration) {
	attrs := []attribute.KeyValue{attribute.String("relayrunner.pool.status", string(obs.Status))}
	var record otellog.Record
	record.SetTimestamp(time.Now())
	if failure == "" {
		record.SetSeverity(otellog.SeverityInfo)
		record.SetBody(attribute.StringValue("Pool status reported"))
	} else {
		span.SetStatus(codes.Error, failure)
		attrs = append(attrs, attribute.String("error.type", failure))
		record.SetSeverity(otellog.SeverityError)
		message := "Pool status report failed"
		if failure == "observe" {
			message = "Pool observation failed"
		}
		record.SetBody(attribute.StringValue(message))
	}

	labels := metric.WithAttributes(attrs...)
	if s.reports != nil {
		s.reports.Add(ctx, 1, labels)
	}
	if s.duration != nil {
		s.duration.Record(ctx, elapsed.Seconds(), labels)
	}
	if c := obs.Capacity; c != nil {
		attrs = append(attrs,
			attribute.Int("relayrunner.pool.slots", c.Slots),
			attribute.Int("relayrunner.pool.assigned", c.Assigned),
			attribute.Int("relayrunner.pool.running", c.Running),
		)
	}
	span.SetAttributes(attrs...)
	record.AddAttributes(attrs...)
	s.Logger.Emit(ctx, record)
}
