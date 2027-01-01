package receiver_test

import (
	"crypto/rand"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"testing/iotest"
	"time"

	"relayrunner.dev/connector-arc/internal/receiver"
	"relayrunner.dev/connector-arc/internal/report"
)

const path = "/runner-pools/test-pool/status"

func ready(at time.Time, assigned, running int) string {
	return fmt.Sprintf(`{"observedAt":%q,"status":"ready","capacity":{"slots":6,"assigned":%d,"running":%d}}`,
		at.Format(time.RFC3339Nano), assigned, running)
}

func request(token, body string) *http.Request {
	req := httptest.NewRequest(http.MethodPut, path, strings.NewReader(body))
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	return req
}

func checkResponse(t *testing.T, r *receiver.Receiver, req *http.Request, want int) {
	t.Helper()
	res := httptest.NewRecorder()
	r.ServeHTTP(res, req)
	if res.Code != want {
		t.Errorf("got status %d, want %d", res.Code, want)
	}
	if res.Body.Len() != 0 {
		t.Error("unexpected response body")
	}
}

func TestAvailability(t *testing.T) {
	token := rand.Text()
	now := time.Now().UTC()
	r := receiver.New("test-pool", token, func() time.Time { return now })
	if r.Available(0) != 0 {
		t.Fatal("pool admitted jobs before the first report")
	}
	for _, tc := range []struct {
		assigned, running, held, want int
	}{
		{0, 0, 0, 6},
		{3, 0, 1, 2},
		{3, 2, 1, 2},
		{3, 2, 9, 0},
		{7, 6, 0, 0},
	} {
		body := ready(now, tc.assigned, tc.running)
		checkResponse(t, r, request(token, body), http.StatusNoContent)
		if got := r.Available(tc.held); got != tc.want {
			t.Errorf("available for %s with %d held = %d, want %d", body, tc.held, got, tc.want)
		}
		now = now.Add(time.Second)
	}
}

func TestUnavailableRevokesCapacity(t *testing.T) {
	for _, status := range []string{"unknown", "unavailable"} {
		t.Run(status, func(t *testing.T) {
			token := rand.Text()
			now := time.Now().UTC()
			r := receiver.New("test-pool", token, func() time.Time { return now })
			checkResponse(t, r, request(token, ready(now.Add(-time.Second), 0, 0)), http.StatusNoContent)
			body := fmt.Sprintf(`{"observedAt":%q,"status":%q}`, now.Format(time.RFC3339Nano), status)
			checkResponse(t, r, request(token, body), http.StatusNoContent)
			checkResponse(t, r, request(token, body), http.StatusNoContent)
			checkResponse(t, r, request(token, ready(now, 0, 0)), http.StatusConflict)
			if r.Available(0) != 0 {
				t.Fatal("retained capacity after status changed")
			}
		})
	}
}

func TestObservationOrderingAndExpiry(t *testing.T) {
	token := rand.Text()
	now := time.Now().UTC()
	r := receiver.New("test-pool", token, func() time.Time { return now })
	body := ready(now, 2, 0)
	checkResponse(t, r, request(token, body), http.StatusNoContent)
	checkResponse(t, r, request(token, ready(now.Add(-time.Second), 0, 0)), http.StatusConflict)
	checkResponse(t, r, request(token, ready(now, 2, 1)), http.StatusConflict)
	now = now.Add(report.TTL - time.Second)
	checkResponse(t, r, request(token, body), http.StatusNoContent)
	if r.Available(0) != 4 {
		t.Fatal("earlier observation replaced the latest report")
	}
	now = now.Add(2 * time.Second)
	checkResponse(t, r, request(token, body), http.StatusBadRequest)
	if r.Available(0) != 0 {
		t.Fatal("replay extended the expiry")
	}
}

func TestRejectedRequests(t *testing.T) {
	token := rand.Text()
	now := time.Now().UTC()
	r := receiver.New("test-pool", token, func() time.Time { return now })
	body := ready(now, 0, 0)
	for _, tc := range []struct {
		name string
		edit func(*http.Request)
		want int
	}{
		{"different pool", func(req *http.Request) { req.URL.Path = "/runner-pools/another/status" }, 404},
		{"wrong credential", func(req *http.Request) { req.Header.Set("Authorization", "Bearer "+rand.Text()) }, 401},
		{"missing credential", func(req *http.Request) { req.Header.Del("Authorization") }, 401},
		{"multiple credentials", func(req *http.Request) { req.Header.Add("Authorization", "Bearer "+rand.Text()) }, 401},
		{"wrong media type", func(req *http.Request) { req.Header.Set("Content-Type", "text/plain") }, 415},
		{"wrong method", func(req *http.Request) { req.Method = http.MethodPost }, 405},
		{"interrupted body", func(req *http.Request) { req.Body = io.NopCloser(iotest.ErrReader(io.ErrUnexpectedEOF)) }, 400},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := request(token, body)
			tc.edit(req)
			checkResponse(t, r, req, tc.want)
		})
	}
	checkResponse(t, r, request(token, "{}"), http.StatusBadRequest)
	checkResponse(t, r, request(token, body+strings.Repeat(" ", 4097-len(body))), http.StatusRequestEntityTooLarge)
	if r.Available(0) != 0 {
		t.Fatal("rejected request added capacity")
	}
	checkResponse(t, r, request(token, body+strings.Repeat(" ", 4096-len(body))), http.StatusNoContent)
}

func TestConcurrentReports(t *testing.T) {
	token := rand.Text()
	now := time.Now().UTC()
	r := receiver.New("test-pool", token, func() time.Time { return now })
	var wg sync.WaitGroup
	for i := range 6 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			req := request(token, ready(now.Add(-time.Duration(i)*time.Second), i, 0))
			res := httptest.NewRecorder()
			r.ServeHTTP(res, req)
			if res.Code != http.StatusNoContent && res.Code != http.StatusConflict {
				t.Errorf("unexpected status %d", res.Code)
			}
			r.Available(0)
		}()
	}
	wg.Wait()
	if r.Available(0) != 6 {
		t.Fatal("concurrent reports did not retain the most recent assignment count")
	}
}
