package integration_test

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/pem"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"relayrunner.dev/connector-arc/internal/arc"
	"relayrunner.dev/connector-arc/internal/receiver"
	"relayrunner.dev/connector-arc/internal/report"
	"relayrunner.dev/connector-arc/internal/testfixture"
)

type imageResult struct {
	submitted, accepted, handshakes atomic.Int32
	observation                     atomic.Pointer[report.Observation]
	pool                            *receiver.Receiver
	err                             error
}

type dockerImage struct{ name, platform, otlpEndpoint string }

func localImage(t *testing.T) dockerImage {
	t.Helper()
	image, platform := os.Getenv("RELAYRUNNER_CONNECTOR_ARC_IMAGE"), os.Getenv("RELAYRUNNER_CONNECTOR_ARC_PLATFORM")
	if image == "" {
		t.Skip("set RELAYRUNNER_CONNECTOR_ARC_IMAGE and RELAYRUNNER_CONNECTOR_ARC_PLATFORM for a local Docker smoke test")
	}
	if platform != "linux/amd64" && platform != "linux/arm64" {
		t.Fatal("set RELAYRUNNER_CONNECTOR_ARC_PLATFORM to linux/amd64 or linux/arm64")
	}
	return dockerImage{name: image, platform: platform}
}

// Host networking lets a local image reach the loopback-only TLS fixture
// without exposing the test Kubernetes API on a public interface.
func (image dockerImage) run(t *testing.T, target arc.Pool, handler http.Handler, untrusted bool) *imageResult {
	t.Helper()
	result := &imageResult{pool: receiver.New("example", "pool-fixture", time.Now)}
	api := httptest.NewTLSServer(handler)
	defer api.Close()
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		result.submitted.Add(1)
		var body bytes.Buffer
		r.Body = io.NopCloser(io.TeeReader(r.Body, &body))
		res := httptest.NewRecorder()
		result.pool.ServeHTTP(res, r)
		if res.Code == http.StatusNoContent {
			result.accepted.Add(1)
			obs, err := report.Decode(body.Bytes())
			if err != nil {
				t.Error(err)
			}
			result.observation.Store(&obs)
		}
		w.WriteHeader(res.Code)
	}))
	server.TLS = &tls.Config{
		Certificates: []tls.Certificate{receiverCertificate(t)},
		GetConfigForClient: func(*tls.ClientHelloInfo) (*tls.Config, error) {
			result.handshakes.Add(1)
			return nil, nil
		},
	}
	server.StartTLS()
	defer server.Close()
	host, port, err := net.SplitHostPort(api.Listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}

	dir := t.TempDir()
	const account = "/var/run/secrets/kubernetes.io/serviceaccount"
	const receiverCA = "/var/run/relayrunner-ca/ca.crt"
	args := []string{"run", "--rm", "--pull=never", "--platform", image.platform, "--network=host",
		"--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges", "--memory=64m",
		"-e", "KUBERNETES_SERVICE_HOST=" + host, "-e", "KUBERNETES_SERVICE_PORT=" + port,
		"-e", "SSL_CERT_FILE=" + receiverCA}
	if image.otlpEndpoint != "" {
		args = append(args, "-e", "OTEL_EXPORTER_OTLP_ENDPOINT="+image.otlpEndpoint)
	}
	bundle := filepath.Join(dir, "receiver.crt")
	for dest, data := range map[string][]byte{
		account + "/ca.crt":        pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: api.Certificate().Raw}),
		account + "/token":         []byte("cluster-fixture"),
		"/var/run/connector/token": []byte("pool-fixture"),
	} {
		file := filepath.Join(dir, filepath.Base(filepath.Dir(dest))+"-"+filepath.Base(dest))
		if err := os.WriteFile(file, data, 0644); err != nil {
			t.Fatal(err)
		}
		args = append(args, "--mount", "type=bind,readonly,source="+file+",target="+dest)
	}
	args = append(args, "--mount", "type=bind,readonly,source="+bundle+",target="+receiverCA,
		image.name, "--once", "--namespace="+target.Namespace, "--listener-namespace="+target.ListenerNamespace,
		"--organization="+target.Organization, "--scale-set="+target.ScaleSet, "--relayrunner-url="+server.URL,
		"--pool-id=example", "--token-file=/var/run/connector/token")

	trusted := server.Certificate()
	if untrusted {
		trusted = api.Certificate()
	}
	if err := os.WriteFile(bundle, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: trusted.Raw}), 0644); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 35*time.Second)
	defer cancel()
	result.err = exec.CommandContext(ctx, "docker", args...).Run()
	return result
}

func TestDockerImage(t *testing.T) {
	image := localImage(t)
	target := arc.Pool{Organization: "acme", Namespace: "runners", ListenerNamespace: "system", ScaleSet: "linux"}
	var desired atomic.Int32
	handler := testfixture.KubernetesHandler(t, &desired, "Bearer cluster-fixture")
	for _, tc := range []struct {
		name     string
		replicas int32
		free     int
	}{
		{"cold", 0, 6}, {"starting", 3, 3}, {"untrusted-receiver", 0, 3}, {"forbidden", -1, 0}, {"recovered", 1, 5},
	} {
		t.Run(tc.name, func(t *testing.T) {
			desired.Store(tc.replicas)
			untrusted := tc.name == "untrusted-receiver"
			result := image.run(t, target, handler, untrusted)
			if untrusted {
				if result.err == nil || result.handshakes.Load() == 0 || result.submitted.Load() != 0 {
					t.Fatalf("expected the connector to reject the receiver during TLS negotiation, got %d requests", result.submitted.Load())
				}
				return
			}
			if result.accepted.Load() != 1 || (result.err != nil) != (tc.replicas < 0) || result.pool.Available(0) != tc.free {
				t.Fatalf("received %d reports, expected %d free slots, got %d, Docker error %v", result.accepted.Load(), tc.free, result.pool.Available(0), result.err)
			}
			if tc.replicas < 0 && result.observation.Load().Status != report.Unknown {
				t.Error("expected unknown on Kubernetes error")
			}
		})
	}
}

// The default httptest certificate is shared by every test server.
func receiverCertificate(t *testing.T) tls.Certificate {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	cert := &x509.Certificate{SerialNumber: big.NewInt(1), IPAddresses: []net.IP{net.IPv4(127, 0, 0, 1), net.IPv6loopback}, NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour)}
	der, err := x509.CreateCertificate(rand.Reader, cert, cert, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}
}
