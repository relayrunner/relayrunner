package connector

import (
	"context"
	"errors"
	"flag"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"regexp"
	"strings"
	"syscall"
	"time"

	"relayrunner.dev/connector-arc/internal/arc"
	"relayrunner.dev/connector-arc/internal/telemetry"
)

type config struct {
	target                              arc.Pool
	kubeContext, relay, pool, tokenFile string
	once, dryRun                        bool
}

func Main(args []string, stdout, stderr io.Writer) int {
	var c config
	flags := flag.NewFlagSet("relayrunner-connector-arc", flag.ContinueOnError)
	flags.SetOutput(stderr)
	flags.StringVar(&c.kubeContext, "context", "", "Explicit kubeconfig context for local dry runs (default uses in-cluster credentials)")
	flags.StringVar(&c.target.Organization, "organization", "", "GitHub organization label on the ARC scale set")
	flags.StringVar(&c.target.Namespace, "namespace", "", "Namespace of the AutoscalingRunnerSet")
	flags.StringVar(&c.target.ScaleSet, "scale-set", "", "Kubernetes name of the AutoscalingRunnerSet")
	flags.StringVar(&c.target.ListenerNamespace, "listener-namespace", "", "Namespace of the ARC listener pods")
	flags.StringVar(&c.relay, "relayrunner-url", "", "HTTPS API base URL including any path prefix")
	flags.StringVar(&c.pool, "pool-id", "", "Preconfigured runner pool ID")
	flags.StringVar(&c.tokenFile, "token-file", "", "File containing a pool-scoped reporting token")
	flags.BoolVar(&c.once, "once", false, "Send one observation and exit")
	flags.BoolVar(&c.dryRun, "dry-run", false, "Print one observation without sending it")
	if err := flags.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return 0
		}
		return 2
	}

	logger := log.New(stderr, "", log.LstdFlags)
	if flags.NArg() != 0 {
		logger.Print("unexpected positional arguments")
		return 1
	}
	if err := c.validate(); err != nil {
		logger.Print(err)
		return 1
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	source, err := arc.NewSource(c.target, c.kubeContext)
	if err != nil {
		logger.Print(err)
		return 1
	}
	var providers *telemetry.Providers
	if !c.dryRun {
		providers, err = telemetry.New(ctx)
		if err != nil {
			logger.Print("could not initialize telemetry")
		}
	}
	if providers == nil {
		providers = telemetry.Noop()
	}
	defer func() {
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		if providers.Shutdown(shutdownCtx) != nil {
			logger.Print("could not flush telemetry")
		}
	}()
	if err := run(ctx, c, source, http.DefaultTransport, stdout, logger, providers); err != nil {
		logger.Print(err)
		return 1
	}
	return 0
}

var poolID = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,128}$`)

func (c config) validate() error {
	if err := c.target.Validate(); err != nil {
		return err
	}
	if c.dryRun {
		return nil
	}
	if c.kubeContext != "" {
		return errors.New("use --context only with --dry-run")
	}
	u, err := url.Parse(c.relay)
	if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil || strings.ContainsAny(c.relay, "?#") || !poolID.MatchString(c.pool) || c.tokenFile == "" {
		return errors.New("reporting requires an HTTPS relayrunner-url, pool-id and token-file")
	}
	return nil
}
