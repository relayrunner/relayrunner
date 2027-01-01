package connector

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"strings"
	"time"

	"go.opentelemetry.io/otel/trace"

	"relayrunner.dev/connector-arc/internal/arc"
	"relayrunner.dev/connector-arc/internal/report"
	"relayrunner.dev/connector-arc/internal/telemetry"
)

func run(ctx context.Context, c config, source arc.Source, transport http.RoundTripper, out io.Writer, logger *log.Logger, providers *telemetry.Providers) error {
	if c.dryRun {
		obs, err := observe(ctx, source)
		if ctx.Err() != nil {
			return nil
		}
		return errors.Join(err, json.NewEncoder(out).Encode(obs))
	}

	target := strings.TrimRight(c.relay, "/") + "/runner-pools/" + c.pool + "/status"
	sender := client(transport, c.tokenFile)
	signals := newSignals(providers, logger)
	ticker := time.NewTicker(30 * time.Second)
	defer ticker.Stop()
	for {
		err := signals.cycle(ctx, source, sender, target)
		if ctx.Err() != nil {
			return nil
		}
		if c.once {
			return err
		}
		if err != nil {
			logger.Print(err)
		}
		select {
		case <-ctx.Done():
			return nil
		case <-ticker.C:
		}
	}
}

func observe(ctx context.Context, source arc.Source) (report.Observation, error) {
	readCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	now := time.Now().UTC()
	obs, err := source.Observe(readCtx, now)
	if err == nil && (obs.Validate() != nil || !obs.Fresh(time.Now())) {
		err = errors.New("could not verify a fresh ARC observation")
	}
	if err != nil {
		return report.Observation{ObservedAt: now, Status: report.Unknown}, err
	}
	return obs, nil
}

func (s signals) cycle(ctx context.Context, source arc.Source, sender *http.Client, target string) error {
	start := time.Now()
	ctx, root := s.Tracer.Start(ctx, "report pool status", trace.WithNewRoot())
	defer root.End()

	readCtx, readSpan := s.Tracer.Start(ctx, "observe runner pool")
	obs, observeErr := observe(readCtx, source)
	if observeErr != nil {
		markFailed(readSpan, "observe")
	}
	readSpan.End()
	if ctx.Err() != nil {
		return ctx.Err()
	}

	sendCtx, sendSpan := s.Tracer.Start(ctx, "send pool status")
	sendErr := send(sendCtx, sender, target, obs)
	if sendErr != nil {
		markFailed(sendSpan, "send")
	}
	sendSpan.End()

	s.record(ctx, root, obs, failureStage(observeErr, sendErr), time.Since(start))
	return errors.Join(observeErr, sendErr)
}
