package cores

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

func TestDeployEnsuresTargetImage(t *testing.T) {
	repo := "ghcr.io/ivanli-cn/token-ne-core"
	digest := testDigest("3")
	for _, tc := range []struct {
		name string
		auto *bool
		want bool
	}{
		{"default auto advance", nil, true},
		{"explicitly disabled", ptr(false), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			created := time.Now().UTC()
			var stored []byte
			db := &fakeDB{}
			db.row = func(q string, _ []any) fakeRow {
				switch {
				case strings.Contains(q, "from core_versions where version=$1 for share"):
					return fakeRow{values: []any{"version-id", 1, 2, 2}}
				case strings.Contains(q, "from core_versions where version=$1"):
					return fakeRow{values: []any{"version-id", "0.2.0", repo + ":0.2.0", nil, false, 1, 2, 2}}
				case strings.Contains(q, "from core_deployments where state not in"):
					return fakeRow{err: pgx.ErrNoRows}
				case strings.Contains(q, "from core_deployments where id=$1"):
					return fakeRow{values: []any{"deployment-id", nil, "0.2.0", "warming", map[string]int{}, stored, nil, created, created}}
				}
				return fakeRow{err: pgx.ErrNoRows}
			}
			db.exec = func(q string, a []any) error {
				if q == `update core_deployments set progress=$2 where id=$1` {
					stored, _ = a[1].([]byte)
				}
				return nil
			}
			docker := &fakeDocker{image: Image{RepoDigests: []string{repo + "@" + digest}}}
			r := Runtime{Pool: db, Docker: docker, CoreImage: repo, Project: "project", Networks: []string{"edge", "core-control"}, StateHostDir: "/srv/cores", CoreURL: "http://api:8080", Token: "token"}
			deployment, e := r.Deploy(context.Background(), "operator", DeploymentRequest{Version: "0.2.0", Replicas: 1, AutoAdvance: tc.auto})
			if e != nil {
				t.Fatal(e)
			}
			if docker.pulls != 1 || len(docker.created) != 1 || docker.starts != 1 {
				t.Fatalf("image work: pulls=%d created=%d starts=%d", docker.pulls, len(docker.created), docker.starts)
			}
			if docker.created[0].Image != repo+"@"+digest {
				t.Fatalf("container image: %q", docker.created[0].Image)
			}
			if !strings.Contains(strings.Join(db.writes, "\n"), "update core_versions set image_ref=$3,image_digest=$2 where id=$1") {
				t.Fatalf("resolved digest not persisted: %v", db.writes)
			}
			if deployment.AutoAdvance != tc.want {
				t.Fatalf("auto advance: %t", deployment.AutoAdvance)
			}
		})
	}
}

func TestAutoAdvanceReadyToShifting(t *testing.T) {
	base := validStatus()
	oldStatus := validStatus()
	oldStatus.Version = "0.1.0"
	newStatus := validStatus()
	newStatus.Version = "1.0.0"
	now := time.Now()
	if !(progress{}).autoAdvance() {
		t.Fatal("missing auto-advance policy did not default to true")
	}
	for _, tc := range []struct {
		name    string
		auto    *bool
		started time.Time
		advance bool
	}{
		{"auto advance", ptr(true), now.Add(-2 * time.Minute), true},
		{"disabled", ptr(false), now.Add(-2 * time.Minute), false},
		{"minimum stage not elapsed", ptr(true), now.Add(-10 * time.Second), false},
		{"legacy record", nil, now.Add(-2 * time.Minute), true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			old := instanceRow{ID: "old", Version: "0.1.0", State: "running", Address: "old:8080", Weight: 100, ContainerID: ptr("old"), Heartbeat: &now, Desired: ptr(int64(1)), Applied: ptr(int64(1))}
			fresh := instanceRow{ID: "new", Version: "1.0.0", State: "running", Address: "new:8080", Weight: 0, ContainerID: ptr("new"), Heartbeat: &now, Desired: ptr(int64(1)), Applied: ptr(int64(1))}
			p := progress{Stage: 0, From: map[string]int{"old": 100}, To: map[string]int{"new": 100}, Started: tc.started, Minimum: 60, Deadline: 1800, AutoAdvance: tc.auto}
			raw, _ := json.Marshal(p)
			var shifted []any
			db := &fakeDB{row: func(q string, _ []any) fakeRow {
				switch {
				case strings.Contains(q, "from core_deployments where state not in"):
					return fakeRow{values: []any{"deployment-id", "ready", raw}}
				case strings.Contains(q, "exists"):
					return fakeRow{values: []any{false}}
				}
				return fakeRow{err: pgx.ErrNoRows}
			}, rows: func(string, []any) [][]any { return [][]any{instanceValues(old), instanceValues(fresh)} }}
			db.exec = func(q string, a []any) error {
				if strings.Contains(q, "set weight=$2") {
					switch a[0] {
					case "old":
						old.Weight = a[1].(int)
					case "new":
						fresh.Weight = a[1].(int)
					}
				}
				if strings.Contains(q, "update core_deployments set state=$2,target_weights=$3,progress=$4") {
					shifted = append([]any{}, a...)
				}
				return nil
			}
			traffic := &fakeTraffic{}
			peer := &fakePeer{
				meta:     map[string]string{"old:8080": oldStatus.Version, "new:8080": newStatus.Version},
				statuses: map[string]Status{"old": oldStatus, "new": newStatus},
			}
			r := Runtime{Pool: db, Docker: &fakeDocker{}, Peer: peer, Caddy: traffic, Config: fixedSnapshot{Snapshot{Revision: 1, Hash: base.Config.Hash, Schema: base.Config.Schema}}}
			if e := r.advance(context.Background()); e != nil {
				t.Fatal(e)
			}
			if !tc.advance {
				if len(shifted) != 0 || old.Weight != 100 || fresh.Weight != 0 || traffic.calls != 0 {
					t.Fatalf("ready deployment advanced: %#v old=%d new=%d", shifted, old.Weight, fresh.Weight)
				}
				return
			}
			if len(shifted) == 0 || shifted[1] != "shifting" {
				t.Fatalf("deployment state write: %#v", shifted)
			}
			weights := shifted[2].(map[string]int)
			if weights["old"] != 90 || weights["new"] != 10 || old.Weight != 90 || fresh.Weight != 10 {
				t.Fatalf("stage weights: %#v old=%d new=%d", weights, old.Weight, fresh.Weight)
			}
			if traffic.calls == 0 {
				t.Fatal("traffic not applied")
			}
		})
	}
}

func TestShiftScopesWeightsToDeploymentInstances(t *testing.T) {
	oldStatus := validStatus()
	oldStatus.Version = "0.1.0"
	newStatus := validStatus()
	newStatus.Version = "1.0.0"
	now := time.Now()
	old := instanceRow{ID: "old", Version: "0.1.0", State: "running", Address: "old:8080", Weight: 100, ContainerID: ptr("old"), Heartbeat: &now, Desired: ptr(int64(1)), Applied: ptr(int64(1))}
	fresh := instanceRow{ID: "new", Version: "1.0.0", State: "running", Address: "new:8080", Weight: 0, ContainerID: ptr("new"), Heartbeat: &now, Desired: ptr(int64(1)), Applied: ptr(int64(1))}
	// Another instance runs the new version outside this deployment. It must not
	// absorb any of the submitted version weight.
	other := instanceRow{ID: "other", Version: "1.0.0", State: "running", Address: "other:8080", Weight: 0, ContainerID: ptr("other"), Heartbeat: &now, Desired: ptr(int64(1)), Applied: ptr(int64(1))}
	p := progress{Stage: 0, From: map[string]int{"old": 100}, To: map[string]int{"new": 100}, Started: now.Add(-2 * time.Minute), Minimum: 60, Deadline: 1800}
	raw, _ := json.Marshal(p)
	db := &fakeDB{row: func(q string, _ []any) fakeRow {
		switch {
		case strings.Contains(q, "select state,progress from core_deployments"):
			return fakeRow{values: []any{"shifting", raw}}
		case strings.Contains(q, "exists"):
			return fakeRow{values: []any{false}}
		}
		return fakeRow{err: pgx.ErrNoRows}
	}, rows: func(string, []any) [][]any {
		return [][]any{instanceValues(old), instanceValues(fresh), instanceValues(other)}
	}}
	db.exec = func(q string, a []any) error {
		if strings.Contains(q, "set weight=$2") {
			switch a[0] {
			case "old":
				old.Weight = a[1].(int)
			case "new":
				fresh.Weight = a[1].(int)
			case "other":
				other.Weight = a[1].(int)
			}
		}
		return nil
	}
	traffic := &fakeTraffic{}
	peer := &fakePeer{
		meta:     map[string]string{"old:8080": oldStatus.Version, "new:8080": newStatus.Version, "other:8080": newStatus.Version},
		statuses: map[string]Status{"old": oldStatus, "new": newStatus, "other": newStatus},
	}
	r := Runtime{Pool: db, Docker: &fakeDocker{}, Peer: peer, Caddy: traffic, Config: fixedSnapshot{Snapshot{Revision: 1, Hash: oldStatus.Config.Hash, Schema: oldStatus.Config.Schema}}}
	if e := r.Shift(context.Background(), uuid.NewString(), map[string]int{"0.1.0": 90, "1.0.0": 10}); e != nil {
		t.Fatal(e)
	}
	if old.Weight != 90 || fresh.Weight != 10 || other.Weight != 0 {
		t.Fatalf("scoped weights: old=%d new=%d other=%d", old.Weight, fresh.Weight, other.Weight)
	}
}

// The legacy stop is deferred until the reconcile transaction commits, so a
// later row's failure cannot leave a stopped container with no proof.
func TestLegacyRetirementStopWaitsForTheReconcileCommit(t *testing.T) {
	legacyID, managedID := uuid.NewString(), uuid.NewString()
	docker := &fakeDocker{containers: []Container{
		{ID: "legacy", Name: "/token-ne-core", State: "running", Labels: map[string]string{RoleLabel: "core", InstanceLabel: legacyID, VersionLabel: "0.0.3", "com.docker.compose.project": "test"}},
		{ID: "managed", Name: "/managed", State: "running", Labels: map[string]string{RoleLabel: "core", InstanceLabel: managedID, VersionLabel: "0.0.6", DeploymentLabel: uuid.NewString(), "com.docker.compose.project": "test"}},
	}}
	db := &fakeDB{rows: func(string, []any) [][]any {
		return [][]any{
			{legacyID, uuid.NewString(), "0.0.1", ptr("legacy"), "token-ne-core", "running", 0, nil, false},
			{managedID, uuid.NewString(), "0.0.5", ptr("managed"), "managed", "running", 0, ptr("deployment"), false},
		}
	}}
	status := validStatus()
	status.Instance, status.Version = legacyID, "0.0.3"
	r := Runtime{Pool: db, Docker: docker, Peer: &fakePeer{status: status}, Project: "test"}
	if e := r.reconcile(context.Background()); !errors.Is(e, ErrConflict) {
		t.Fatalf("reconcile = %v, want the later row's conflict", e)
	}
	if docker.stops != 0 {
		t.Fatalf("legacy container stopped before the reconcile committed: stops=%d", docker.stops)
	}
	if strings.Contains(strings.Join(db.writes, "\n"), "spool_zero_at=$6") {
		t.Fatalf("legacy proof landed in the rolled-back transaction: %v", db.writes)
	}

}

// finishDrain and the shutdown heartbeat can put the row into draining before
// the post-commit retirement runs; the proof must still be persisted.
func TestLegacyRetirementPersistsProofForADrainingRow(t *testing.T) {
	id := uuid.NewString()
	docker := &fakeDocker{containers: []Container{{ID: "legacy", Name: "/token-ne-core", State: "running", Labels: map[string]string{RoleLabel: "core", InstanceLabel: id, VersionLabel: "0.0.3", "com.docker.compose.project": "test"}}}}
	db := &fakeDB{rows: func(string, []any) [][]any {
		return [][]any{{id, uuid.NewString(), "0.0.1", ptr("legacy"), "token-ne-core", "draining", 0, nil, false}}
	}}
	db.row = func(q string, _ []any) fakeRow {
		if strings.Contains(q, "select weight,state,deployment_id::text") {
			return fakeRow{values: []any{0, "draining", nil}}
		}
		return fakeRow{err: pgx.ErrNoRows}
	}
	status := validStatus()
	status.Instance, status.Version = id, "0.0.3"
	r := Runtime{Pool: db, Docker: docker, Peer: &fakePeer{status: status}, Project: "test"}
	if err := r.reconcile(context.Background()); err != nil {
		t.Fatal(err)
	}
	if docker.stops != 1 {
		t.Fatalf("stops=%d", docker.stops)
	}
	writes := strings.Join(db.writes, "\n")
	if !strings.Contains(writes, "spool_zero_at=$6") {
		t.Fatalf("draining legacy row did not persist the proof: %v", db.writes)
	}
	if strings.Contains(writes, "and state='running'") {
		t.Fatal("proof write still depends on the row state")
	}
	observed := false
	for _, arg := range db.args {
		if _, ok := arg.(time.Time); ok {
			observed = true
		}
	}
	if !observed {
		t.Fatal("proof write did not bind the observation timestamp")
	}
}

func TestLegacyRetirementSkipsARevivedRow(t *testing.T) {
	id := uuid.NewString()
	docker := &fakeDocker{containers: []Container{{ID: "legacy", Name: "/token-ne-core", State: "running", Labels: map[string]string{RoleLabel: "core", InstanceLabel: id, VersionLabel: "0.0.3", "com.docker.compose.project": "test"}}}}
	db := &fakeDB{rows: func(string, []any) [][]any {
		return [][]any{{id, uuid.NewString(), "0.0.1", ptr("legacy"), "token-ne-core", "running", 0, nil, false}}
	}}
	db.row = func(q string, _ []any) fakeRow {
		if strings.Contains(q, "select weight,state,deployment_id::text") {
			return fakeRow{values: []any{100, "running", nil}}
		}
		return fakeRow{err: pgx.ErrNoRows}
	}
	status := validStatus()
	status.Instance, status.Version = id, "0.0.3"
	r := Runtime{Pool: db, Docker: docker, Peer: &fakePeer{status: status}, Project: "test"}
	if err := r.reconcile(context.Background()); err != nil {
		t.Fatal(err)
	}
	if docker.stops != 0 {
		t.Fatalf("revived row was stopped: stops=%d", docker.stops)
	}
	if strings.Contains(strings.Join(db.writes, "\n"), "spool_zero_at=$6") {
		t.Fatal("revived row received a proof")
	}
}
