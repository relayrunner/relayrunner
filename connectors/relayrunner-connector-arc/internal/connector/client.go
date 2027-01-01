package connector

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"time"

	"relayrunner.dev/connector-arc/internal/report"
)

func send(ctx context.Context, client *http.Client, endpoint string, o report.Observation) error {
	data, err := json.Marshal(o)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, endpoint, bytes.NewReader(data))
	if err != nil {
		return errors.New("invalid reporting endpoint")
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		return errors.New("report failed, check connectivity and the reporting token file")
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent {
		return fmt.Errorf("receiver returned HTTP %d", resp.StatusCode)
	}
	return nil
}

func noRedirect(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }

func client(base http.RoundTripper, file string) *http.Client {
	if file != "" {
		base = bearerTransport{base, file}
	}
	return &http.Client{
		Transport: base, Timeout: 10 * time.Second,
		CheckRedirect: noRedirect,
	}
}

type bearerTransport struct {
	base http.RoundTripper
	file string
}

// Reopen projected Kubernetes secrets after every rotation.
func (t bearerTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	f, err := os.Open(t.file)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, 8193))
	token := strings.TrimSpace(string(data))
	if err != nil || len(data) > 8192 || token == "" || strings.ContainsAny(token, " \t\r\n") {
		return nil, errors.New("invalid token file")
	}
	r := req.Clone(req.Context())
	r.Header.Set("Authorization", "Bearer "+token)
	return t.base.RoundTrip(r)
}
