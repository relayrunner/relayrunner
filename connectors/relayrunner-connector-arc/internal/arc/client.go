package arc

import (
	"errors"
	"net/http"
	"strings"
	"time"

	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"
)

// NewSource uses the pod service account unless a kubeconfig context is explicitly supplied.
func NewSource(pool Pool, kubeContext string) (Source, error) {
	var cfg *rest.Config
	var err error
	if kubeContext == "" {
		cfg, err = rest.InClusterConfig()
	} else {
		rules := clientcmd.NewDefaultClientConfigLoadingRules()
		overrides := &clientcmd.ConfigOverrides{CurrentContext: kubeContext}
		cfg, err = clientcmd.NewNonInteractiveDeferredLoadingClientConfig(rules, overrides).ClientConfig()
	}
	if err != nil || cfg.Insecure || !strings.HasPrefix(cfg.Host, "https://") {
		return Source{}, errors.New("provide a trusted Kubernetes API through the pod service account or an explicit --context for --dry-run")
	}
	cfg.Timeout = 10 * time.Second
	cfg.UserAgent = "relayrunner-connector-arc"
	api, err := rest.HTTPClientFor(cfg)
	if err != nil {
		return Source{}, errors.New("could not initialize Kubernetes API client")
	}
	api.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	return Source{Pool: pool, API: cfg.Host, Kubernetes: api}, nil
}
