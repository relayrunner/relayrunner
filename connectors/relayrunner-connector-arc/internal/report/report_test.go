package report_test

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"relayrunner.dev/connector-arc/internal/report"
)

func TestWireFormat(t *testing.T) {
	const valid = `{"observedAt":"2026-01-01T00:00:00Z","status":"ready","capacity":{"slots":4,"assigned":2,"running":0}}`
	o, err := report.Decode([]byte(valid))
	if err != nil {
		t.Fatal(err)
	}
	b, err := json.Marshal(o)
	if err != nil || string(b) != valid {
		t.Fatalf("unexpected round-trip: %s, %v", b, err)
	}
	for _, test := range [][2]string{
		{`"slots":4`, `"maximum":4`},
		{`"slots":4`, `"slots":4,"slots":8`},
		{`"assigned":2,`, ""},
		{`"assigned":2`, `"assigned":null`},
		{`"running":0`, `"running":3`},
		{`"slots":4`, `"slots":2147483648`},
		{`"ready"`, `"unknown"`},
		{`"status"`, `"Status"`},
		{`"status"`, `"label":"other","status"`},
		{`"status"`, `"sampledAt":null,"status"`},
		{`"status"`, `"sampledAt":"2026-01-02T00:00:00Z","status"`},
		{`"running":0`, `"running":-1`},
		{`"running":0`, `"running":0.1`},
		{`}}`, `}}{}`},
	} {
		if _, err := report.Decode([]byte(strings.Replace(valid, test[0], test[1], 1))); err == nil {
			t.Errorf("accepted %v", test)
		}
	}
}

func TestOldDataCannotBeRefreshedByNewReport(t *testing.T) {
	now := time.Now().UTC()
	o := report.Observation{ObservedAt: now, SampledAt: now.Add(-report.TTL), Status: report.Unavailable}
	if o.Fresh(now) {
		t.Fatal("stale observation")
	}
	o.SampledAt = o.SampledAt.Add(time.Millisecond)
	if !o.Fresh(now) {
		t.Fatal("premature expiry")
	}
}
