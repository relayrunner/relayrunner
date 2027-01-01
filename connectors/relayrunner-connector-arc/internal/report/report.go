// Package report defines the provider-independent runner pool observation.
package report

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"time"
)

const (
	TTL      = 90 * time.Second
	MaxCount = 1<<31 - 1
)

type Status string

const (
	Ready       Status = "ready"
	Unavailable Status = "unavailable"
	Unknown     Status = "unknown"
)

type Observation struct {
	ObservedAt time.Time `json:"observedAt"`
	SampledAt  time.Time `json:"sampledAt,omitzero"`
	Status     Status    `json:"status"`
	Capacity   *Capacity `json:"capacity,omitempty"`
}

type Capacity struct {
	Slots    int `json:"slots"`
	Assigned int `json:"assigned"`
	Running  int `json:"running"`
}

var errInvalid = errors.New("invalid pool observation")

func (o Observation) Validate() error {
	if o.ObservedAt.IsZero() || o.SampledAt.After(o.ObservedAt) {
		return errInvalid
	}
	c := o.Capacity
	switch o.Status {
	case Ready:
		if c == nil || c.Slots <= 0 || c.Slots > MaxCount ||
			c.Running < 0 || c.Assigned < c.Running || c.Assigned > MaxCount {
			return errInvalid
		}
	case Unavailable, Unknown:
		if c != nil {
			return errInvalid
		}
	default:
		return errInvalid
	}
	return nil
}

func (o Observation) Fresh(now time.Time) bool {
	age := now.Sub(o.ObservedAt)
	return age >= -5*time.Second && age < TTL && (o.SampledAt.IsZero() || now.Sub(o.SampledAt) < TTL)
}

// Decode rejects ambiguous keys and missing counts. Missing assignments must
// never be interpreted as an idle pool.
func Decode(data []byte) (Observation, error) {
	var o Observation
	var raw, sampled json.RawMessage
	if err := fields(data, map[string]any{
		"observedAt": &o.ObservedAt, "sampledAt": &sampled, "status": &o.Status, "capacity": &raw,
	}); err != nil {
		return Observation{}, err
	}
	if sampled != nil && (json.Unmarshal(sampled, &o.SampledAt) != nil || o.SampledAt.IsZero()) {
		return Observation{}, errInvalid
	}
	if raw != nil {
		c := Capacity{Slots: -1, Assigned: -1, Running: -1}
		if err := fields(raw, map[string]any{
			"slots": &c.Slots, "assigned": &c.Assigned, "running": &c.Running,
		}); err != nil {
			return Observation{}, err
		}
		o.Capacity = &c
	}
	return o, o.Validate()
}

func fields(data []byte, allowed map[string]any) error {
	d := json.NewDecoder(bytes.NewReader(data))
	if start, err := d.Token(); err != nil || start != json.Delim('{') {
		return errInvalid
	}
	for d.More() {
		key, err := d.Token()
		name, ok := key.(string)
		if err != nil || !ok || allowed[name] == nil || d.Decode(allowed[name]) != nil {
			return errInvalid
		}
		delete(allowed, name)
	}
	if end, err := d.Token(); err != nil || end != json.Delim('}') {
		return errInvalid
	}
	if _, err := d.Token(); err != io.EOF {
		return errInvalid
	}
	return nil
}
