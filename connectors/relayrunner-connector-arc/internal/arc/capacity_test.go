package arc

import (
	"fmt"
	"strings"
	"testing"

	"relayrunner.dev/connector-arc/internal/report"
)

func worker(phase string, ready bool, jobID string) string {
	return fmt.Sprintf(`{
		"metadata":{"namespace":"arc-runners",
			"labels":{"actions.github.com/organization":"example","actions.github.com/scale-set-name":"linux-build","actions.github.com/scale-set-namespace":"arc-runners"},
			"ownerReferences":[{"apiVersion":"actions.github.com/v1alpha1","kind":"EphemeralRunnerSet","controller":true,"name":"linux-build","uid":"ers-uid"}]},
		"status":{"phase":%q,"ready":%t,"jobId":%q}}`, phase, ready, jobID)
}

func TestARC0151PoolObservations(t *testing.T) {
	twoRunning := worker("Running", true, "1") + "," + worker("Running", true, "2")
	for _, tc := range []struct {
		name          string
		maxRunners    int
		spec, runners string
		want          report.Capacity
	}{
		{"six slots at zero", 6, `{"actionableRevision":9}`, "", report.Capacity{Slots: 6, Assigned: 0, Running: 0}},
		{"four slots at zero", 4, `{"actionableRevision":9}`, "", report.Capacity{Slots: 4, Assigned: 0, Running: 0}},
		{"one worker starting", 5, `{"actionableRevision":9,"replicas":3}`, twoRunning, report.Capacity{Slots: 5, Assigned: 3, Running: 2}},
		{"two workers running", 5, `{"actionableRevision":9,"replicas":2}`, twoRunning, report.Capacity{Slots: 5, Assigned: 2, Running: 2}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := cluster()
			f.set = strings.Replace(f.set, `"maxRunners":6`, fmt.Sprintf(`"maxRunners":%d`, tc.maxRunners), 1)
			f.ephemeralSet = strings.NewReplacer(
				`"spec":{}`, `"spec":`+tc.spec,
				`"status":{`, `"status":{"appliedActionableRevision":9,`,
			).Replace(f.ephemeralSet)
			f.runners = tc.runners
			got, err := f.observe(t)
			if err != nil || got.Status != report.Ready || got.Capacity == nil || *got.Capacity != tc.want {
				t.Fatalf("want ready %+v, got %q %+v, err %v", tc.want, got.Status, got.Capacity, err)
			}
		})
	}
}

func TestKubernetesCapacity(t *testing.T) {
	active := worker("Running", true, "1")
	idle := worker("Pending", true, "")
	bound := worker("Pending", false, "2")
	for _, tc := range []struct {
		name              string
		minimum, desired  int
		runners           []string
		assigned, running int
	}{
		{"starting from zero", 0, 3, nil, 3, 0},
		{"provisioning", 0, 3, []string{active, worker("Pending", false, "")}, 3, 1},
		{"assignment before running", 0, 0, []string{bound}, 1, 0},
		{"scale down in progress", 0, 0, []string{active, bound}, 2, 1},
		{"completed", 0, 0, []string{worker("Succeeded", false, "3")}, 0, 0},
		{"warm idle", 2, 2, []string{idle, idle}, 0, 0},
		{"warm capacity starting", 2, 4, []string{active, idle, idle}, 2, 1},
		{"busy at limit", 2, 6, []string{active}, 6, 1},
		{"smaller slot limit", 0, 7, []string{active}, 7, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := cluster()
			f.set = strings.Replace(f.set, `"minRunners":0`, fmt.Sprintf(`"minRunners":%d`, tc.minimum), 1)
			f.ephemeralSet = strings.Replace(f.ephemeralSet, `"spec":{}`, fmt.Sprintf(`"spec":{"replicas":%d}`, tc.desired), 1)
			f.runners = strings.Join(tc.runners, ",")
			got, err := f.observe(t)
			want := report.Capacity{Slots: 6, Assigned: tc.assigned, Running: tc.running}
			if err != nil || got.Status != report.Ready || got.Capacity == nil || *got.Capacity != want {
				t.Fatalf("want %+v, got %+v, err %v", want, got.Capacity, err)
			}
		})
	}
}

func TestPagedRunnerAssignments(t *testing.T) {
	f := cluster()
	f.runners = worker("Running", true, "1")
	f.nextRunners = worker("Pending", false, "2")
	o, err := f.observe(t)
	if err != nil || o.Capacity == nil || o.Capacity.Assigned != 2 || o.Capacity.Running != 1 {
		t.Fatalf("incomplete assignment count: %+v, %v", o.Capacity, err)
	}
}

func TestStaleRunnerSetRevision(t *testing.T) {
	f := cluster()
	f.ephemeralSet = strings.Replace(f.ephemeralSet, `"spec":{}`, `"spec":{"actionableRevision":2}`, 1)
	if o, err := f.observe(t); err == nil || o.Capacity != nil {
		t.Fatal("accepted a stale runner set")
	}
}

func TestRejectsUncertainWorkerCounts(t *testing.T) {
	for _, item := range []string{
		worker("Failed", false, ""), worker("Outdated", false, ""),
		strings.Replace(worker("Running", true, "1"), "ers-uid", "old-uid", 1),
		strings.Replace(worker("Pending", true, ""), "linux-build", "other", 1),
	} {
		f := cluster()
		f.runners = item
		if o, err := f.observe(t); err == nil || o.Capacity != nil {
			t.Fatal("accepted uncertain count")
		}
	}
}
