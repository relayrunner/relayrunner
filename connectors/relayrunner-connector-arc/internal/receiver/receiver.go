package receiver

import (
	"crypto/sha256"
	"crypto/subtle"
	"errors"
	"io"
	"mime"
	"net/http"
	"net/url"
	"sync"
	"time"

	"relayrunner.dev/connector-arc/internal/report"
)

// Receiver is an in-memory contract example for one preconfigured pool.
type Receiver struct {
	path string
	auth [sha256.Size]byte
	now  func() time.Time

	mu     sync.Mutex
	latest report.Observation
}

func New(poolID, token string, now func() time.Time) *Receiver {
	return &Receiver{
		path: "/runner-pools/" + url.PathEscape(poolID) + "/status",
		auth: sha256.Sum256([]byte("Bearer " + token)),
		now:  now,
	}
}

func (r *Receiver) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	auth := sha256.Sum256([]byte(req.Header.Get("Authorization")))
	if len(req.Header.Values("Authorization")) != 1 || subtle.ConstantTimeCompare(auth[:], r.auth[:]) != 1 {
		w.Header().Set("WWW-Authenticate", "Bearer")
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	if req.URL.EscapedPath() != r.path {
		w.WriteHeader(http.StatusNotFound)
		return
	}
	if req.Method != http.MethodPut {
		w.Header().Set("Allow", http.MethodPut)
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	media, _, err := mime.ParseMediaType(req.Header.Get("Content-Type"))
	if err != nil || media != "application/json" || len(req.Header.Values("Content-Type")) != 1 {
		w.WriteHeader(http.StatusUnsupportedMediaType)
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, req.Body, 4096))
	var tooLarge *http.MaxBytesError
	if errors.As(err, &tooLarge) {
		w.WriteHeader(http.StatusRequestEntityTooLarge)
		return
	}
	if err != nil {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	next, err := report.Decode(body)
	if err != nil {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	w.WriteHeader(r.accept(next))
}

func (r *Receiver) accept(next report.Observation) int {
	r.mu.Lock()
	defer r.mu.Unlock()
	if !next.Fresh(r.now()) {
		return http.StatusBadRequest
	}
	prev := r.latest
	if next.ObservedAt.After(prev.ObservedAt) {
		r.latest = next
		return http.StatusNoContent
	}
	if next.ObservedAt.Equal(prev.ObservedAt) && next.SampledAt.Equal(prev.SampledAt) && next.Status == prev.Status &&
		(next.Capacity == nil || *next.Capacity == *prev.Capacity) {
		return http.StatusNoContent
	}
	return http.StatusConflict
}

// Available discounts picks that have not yet appeared in assigned jobs.
func (r *Receiver) Available(held int) int {
	r.mu.Lock()
	defer r.mu.Unlock()
	if held < 0 || r.latest.Status != report.Ready || !r.latest.Fresh(r.now()) {
		return 0
	}
	c := r.latest.Capacity
	return max(0, max(0, c.Slots-c.Assigned)-held)
}
