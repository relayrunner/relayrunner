package connector

import (
	"errors"
	"testing"
)

func TestFailureStage(t *testing.T) {
	err := errors.New("private diagnostic")
	for _, tc := range []struct {
		observeErr, sendErr error
		want                string
	}{
		{nil, nil, ""},
		{err, nil, "observe"},
		{nil, err, "send"},
		{err, err, "observe_and_send"},
	} {
		if got := failureStage(tc.observeErr, tc.sendErr); got != tc.want {
			t.Errorf("got stage %q, want %q", got, tc.want)
		}
	}
}
