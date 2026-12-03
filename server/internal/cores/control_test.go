package cores

import (
	"context"
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

func TestSnapshotAdmissionGates(t *testing.T) {
	s := validStatus()
	snapshot := Snapshot{Revision: 1, Hash: s.Config.Hash, Schema: s.Config.Schema}
	if !snapshot.Matches(s) {
		t.Fatal("healthy controlled snapshot rejected")
	}
	for _, tc := range []struct {
		name   string
		change func(*Status)
	}{
		{"hash", func(s *Status) { s.Config.Hash = Hash([]byte("wrong")) }},
		{"revision", func(s *Status) { s.Config.Revision++ }},
		{"override", func(s *Status) { s.Config.Override = ptr(true) }},
		{"cache", func(s *Status) { s.Config.Source = "cache" }},
		{"uncontrolled", func(s *Status) { s.ControlledAt = nil }},
		{"features", func(s *Status) { s.Features = nil }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := validStatus()
			tc.change(&s)
			if snapshot.Matches(s) {
				t.Fatal("unsafe admission")
			}
		})
	}
	p := &fakePeer{pushErr: ErrOverride}
	r := Runtime{Peer: p}
	if e := r.applySnapshot(context.Background(), instanceRow{ID: s.Instance}, snapshot, Status{}); !errors.Is(e, ErrOverride) {
		t.Fatalf("override push: %v", e)
	}
}

func TestDeploymentStagesAndRollbackWeights(t *testing.T) {
	now := time.Now()
	p := progress{Stage: 0, From: map[string]int{"old": 100}, To: map[string]int{"new": 100}, Started: now, Minimum: 0}
	if p.canAdvance(now.Add(59 * time.Second)) {
		t.Fatal("minimum duration bypass")
	}
	for stage, want := range []int{0, 10, 50, 100} {
		weights := p.weights(stage)
		if weights["new"] != want || weights["old"] != 100-want {
			t.Fatal(weights)
		}
	}
	for p.Stage = 0; p.Stage < 3; p.Stage++ {
		if !p.canAdvance(now.Add(time.Minute)) {
			t.Fatal("stage stuck")
		}
	}
	if p.canAdvance(now.Add(time.Hour)) {
		t.Fatal("advanced beyond 100")
	}
	// Restart serialization preserves the rollback baseline and timer.
	raw, _ := json.Marshal(p)
	var restarted progress
	if e := json.Unmarshal(raw, &restarted); e != nil {
		t.Fatal(e)
	}
	if !reflect.DeepEqual(restarted.weights(0), map[string]int{"old": 100, "new": 0}) {
		t.Fatal("rollback lost baseline")
	}
}

func TestDeploymentNextWeights(t *testing.T) {
	p := progress{
		Stage: 0,
		From:  map[string]int{"old": 100},
		To:    map[string]int{"new": 100},
		History: []weightSample{{
			At:      time.Now().UTC(),
			Weights: map[string]int{"old": 100, "new": 0},
		}},
	}
	raw, _ := json.Marshal(p)
	d := Deployment{State: "ready"}
	setNextWeights(&d, raw)
	if !reflect.DeepEqual(d.Next, map[string]int{"old": 90, "new": 10}) {
		t.Fatalf("ready next weights: %#v", d.Next)
	}
	if !d.AutoAdvance {
		t.Fatal("stored auto-advance policy not reported")
	}
	if len(d.History) != 1 || d.History[0].Weights["old"] != 100 {
		t.Fatalf("weight history not reported: %#v", d.History)
	}
	p.Stage = 1
	raw, _ = json.Marshal(p)
	d = Deployment{State: "shifting"}
	setNextWeights(&d, raw)
	if !reflect.DeepEqual(d.Next, map[string]int{"old": 50, "new": 50}) {
		t.Fatalf("shifting next weights: %#v", d.Next)
	}
	d = Deployment{State: "failed"}
	setNextWeights(&d, raw)
	if d.Next != nil {
		t.Fatalf("terminal deployment exposed next weights: %#v", d.Next)
	}
}

func TestDrainTimeoutAndPruneGuard(t *testing.T) {
	now := time.Now()
	i := instanceRow{State: "draining", DrainStarted: ptr(now.Add(-20 * time.Second)), Observed: &now, Heartbeat: &now, ZeroSamples: 3, Spool: ptr(int64(0))}
	if drainDecision(i, now, time.Minute) != "stop" {
		t.Fatal("zero drain did not complete")
	}
	i.Inflight = 1
	if drainDecision(i, now, time.Minute) != "wait" {
		t.Fatal("inflight ignored")
	}
	i.Inflight = 0
	i.Spool = ptr(int64(1))
	if drainDecision(i, now, time.Minute) != "wait" {
		t.Fatal("unacked ignored")
	}
	if drainDecision(i, now.Add(time.Hour), time.Minute) != "timeout" {
		t.Fatal("timeout ignored")
	}
}

func TestRestartReconciliation(t *testing.T) {
	id := uuid.NewString()
	docker := &fakeDocker{containers: []Container{{ID: "container", Names: []string{"/core-a"}, State: "exited", Labels: map[string]string{RoleLabel: "core", InstanceLabel: id, VersionLabel: "0.1.0", DeploymentLabel: "deployment", "com.docker.compose.project": "test"}}}}
	db := &fakeDB{rows: func(string, []any) [][]any {
		return [][]any{{id, uuid.NewString(), "0.1.0", ptr("container"), "core-a", "running", 100, ptr("deployment"), false}}
	}}
	r := Runtime{Pool: db, Docker: docker, Project: "test"}
	if e := r.reconcile(context.Background()); e != nil {
		t.Fatal(e)
	}
	if docker.starts != 1 {
		t.Fatalf("starts=%d", docker.starts)
	}
	if !strings.Contains(strings.Join(db.writes, "\n"), "config_revision_applied=null") {
		t.Fatal("restart retained stale admission")
	}
	for _, state := range []string{"stopped", "pruned", "draining", "failed"} {
		if shouldRestart(state, "exited", false) {
			t.Fatal("restart terminal state", state)
		}
	}
}

func TestLegacyComposeCoreIsRetired(t *testing.T) {
	id := uuid.NewString()
	docker := &fakeDocker{containers: []Container{{ID: "legacy", Name: "/token-ne-core", State: "running", Labels: map[string]string{RoleLabel: "core", InstanceLabel: id, VersionLabel: "0.0.3", "com.docker.compose.project": "test"}}}}
	db := &fakeDB{rows: func(string, []any) [][]any {
		return [][]any{{id, uuid.NewString(), "0.0.1", ptr("legacy"), "token-ne-core", "running", 0, nil, false}}
	}}
	status := validStatus()
	status.Instance, status.Version = id, "0.0.3"
	r := Runtime{Pool: db, Docker: docker, Peer: &fakePeer{status: status}, Project: "test"}
	if e := r.reconcile(context.Background()); e != nil {
		t.Fatal(e)
	}
	if docker.stops != 1 || !strings.Contains(strings.Join(db.writes, "\n"), "legacy Compose core retired") {
		t.Fatalf("legacy core was not retired: stops=%d writes=%v", docker.stops, db.writes)
	}
	if writes := strings.Join(db.writes, "\n"); !strings.Contains(writes, "spool_zero_at=$6") || !strings.Contains(writes, "draining_started_at=least(coalesce(draining_started_at,$6),$6)") {
		t.Fatalf("legacy retirement did not record the zero proof: %v", db.writes)
	}
}

func TestTrackedCoreWithoutDeploymentLabelIsReconciledAsManaged(t *testing.T) {
	id := uuid.NewString()
	docker := &fakeDocker{containers: []Container{{ID: "managed", Name: "/managed", State: "running", Labels: map[string]string{RoleLabel: "core", InstanceLabel: id, VersionLabel: "0.0.5", "com.docker.compose.project": "test"}}}}
	db := &fakeDB{rows: func(string, []any) [][]any {
		return [][]any{{id, uuid.NewString(), "0.0.5", ptr("managed"), "managed", "running", 0, ptr("deployment"), false}}
	}}
	status := validStatus()
	status.Instance, status.Version = id, "0.0.5"
	r := Runtime{Pool: db, Docker: docker, Peer: &fakePeer{status: status}, Project: "test"}
	if err := r.reconcile(context.Background()); err != nil {
		t.Fatal(err)
	}
	if docker.stops != 0 || strings.Contains(strings.Join(db.writes, "\n"), "legacy Compose core retired") {
		t.Fatalf("tracked core without label was treated as legacy: stops=%d writes=%v", docker.stops, db.writes)
	}
}

func TestTrackedWarmingCoreWithoutDeploymentLabelIsNotRetired(t *testing.T) {
	id := uuid.NewString()
	docker := &fakeDocker{containers: []Container{{ID: "managed", Name: "/managed", State: "running", Labels: map[string]string{RoleLabel: "core", InstanceLabel: id, VersionLabel: "0.0.5", "com.docker.compose.project": "test"}}}}
	db := &fakeDB{rows: func(string, []any) [][]any {
		return [][]any{{id, uuid.NewString(), "0.0.5", ptr("managed"), "managed", "running", 0, ptr("deployment"), false}}
	}}
	status := validStatus()
	status.Instance, status.Version = id, "0.0.5"
	r := Runtime{Pool: db, Docker: docker, Peer: &fakePeer{status: status}, Project: "test"}
	if err := r.reconcile(context.Background()); err != nil {
		t.Fatal(err)
	}
	if docker.stops != 0 {
		t.Fatalf("warming managed core was stopped: stops=%d", docker.stops)
	}
}

func TestMissingLegacyComposeCoreIsNotRecreated(t *testing.T) {
	id := uuid.NewString()
	docker := &fakeDocker{}
	db := &fakeDB{rows: func(string, []any) [][]any {
		return [][]any{{id, uuid.NewString(), "0.0.1", ptr("legacy"), "token-ne-core", "running", 0, nil, false}}
	}}
	r := Runtime{Pool: db, Docker: docker, Project: "test"}
	if err := r.reconcile(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(docker.created) != 0 || docker.starts != 0 || !strings.Contains(strings.Join(db.writes, "\n"), "legacy Compose core retired") {
		t.Fatalf("missing legacy core was recreated: creates=%d starts=%d writes=%v", len(docker.created), docker.starts, db.writes)
	}
}

func TestLegacyComposeCoreWithTrafficIsNotStopped(t *testing.T) {
	id := uuid.NewString()
	docker := &fakeDocker{containers: []Container{{ID: "legacy", Name: "/token-ne-core", State: "running", Labels: map[string]string{RoleLabel: "core", InstanceLabel: id, VersionLabel: "0.0.3", "com.docker.compose.project": "test"}}}}
	db := &fakeDB{rows: func(string, []any) [][]any {
		return [][]any{{id, uuid.NewString(), "0.0.1", ptr("legacy"), "token-ne-core", "running", 100, nil, false}}
	}}
	r := Runtime{Pool: db, Docker: docker, Project: "test"}
	if err := r.reconcile(context.Background()); err != nil {
		t.Fatal(err)
	}
	if docker.stops != 0 || strings.Contains(strings.Join(db.writes, "\n"), "legacy Compose core retired") {
		t.Fatalf("traffic-serving legacy core was changed: stops=%d writes=%v", docker.stops, db.writes)
	}
}

func TestLegacyComposeCoreWithPendingSpoolIsNotStopped(t *testing.T) {
	id := uuid.NewString()
	docker := &fakeDocker{containers: []Container{{ID: "legacy", Name: "/token-ne-core", State: "running", Labels: map[string]string{RoleLabel: "core", InstanceLabel: id, VersionLabel: "0.0.3", "com.docker.compose.project": "test"}}}}
	db := &fakeDB{rows: func(string, []any) [][]any {
		return [][]any{{id, uuid.NewString(), "0.0.1", ptr("legacy"), "token-ne-core", "running", 0, nil, false}}
	}}
	status := validStatus()
	status.Instance, status.Version = id, "0.0.3"
	status.Spool.Unacked = ptr(int64(2))
	r := Runtime{Pool: db, Docker: docker, Peer: &fakePeer{status: status}, Project: "test"}
	if err := r.reconcile(context.Background()); err != nil {
		t.Fatalf("unsafe legacy core retirement blocked reconciliation: %v", err)
	}
	if docker.stops != 0 || strings.Contains(strings.Join(db.writes, "\n"), "legacy Compose core retired") {
		t.Fatalf("legacy core with pending spool was changed: stops=%d writes=%v", docker.stops, db.writes)
	}
	if strings.Contains(strings.Join(db.writes, "\n"), "spool_zero_at=$6") {
		t.Fatalf("unsafe legacy retirement recorded a zero proof: %v", db.writes)
	}

}

func TestLegacyRetirementPersistsDockerListName(t *testing.T) {
	id := uuid.NewString()
	docker := &fakeDocker{containers: []Container{{ID: "legacy", Names: []string{"/token-ne-core"}, State: "running", Labels: map[string]string{RoleLabel: "core", InstanceLabel: id, VersionLabel: "0.0.3", "com.docker.compose.project": "test"}}}}
	var retired []any
	db := &fakeDB{rows: func(string, []any) [][]any {
		return [][]any{{id, uuid.NewString(), "0.0.1", ptr("legacy"), "token-ne-core", "running", 0, nil, false}}
	}}
	db.exec = func(q string, args []any) error {
		if strings.Contains(q, "lifecycle_error='legacy Compose core retired'") {
			retired = append([]any{}, args...)
		}
		return nil
	}
	status := validStatus()
	status.Instance, status.Version = id, "0.0.3"
	r := Runtime{Pool: db, Docker: docker, Peer: &fakePeer{status: status}, Project: "test"}
	if err := r.reconcile(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(retired) < 3 || retired[2] != "token-ne-core" {
		t.Fatalf("retired core persisted an empty identity: args=%v", retired)
	}
}

func TestAdoptedManagedCorePersistsDeployment(t *testing.T) {
	id := uuid.NewString()
	deployment := uuid.NewString()
	docker := &fakeDocker{containers: []Container{{ID: "managed", Names: []string{"/managed"}, State: "running", Labels: map[string]string{RoleLabel: "core", InstanceLabel: id, VersionLabel: "0.0.5", DeploymentLabel: deployment, "com.docker.compose.project": "test"}}}}
	var inserted []any
	db := &fakeDB{row: func(q string, _ []any) fakeRow {
		switch {
		case strings.Contains(q, "from core_versions where version=$1"):
			return fakeRow{values: []any{"version-id"}}
		case strings.Contains(q, "from core_deployments where id=$1"):
			return fakeRow{values: []any{true}}
		}
		return fakeRow{err: pgx.ErrNoRows}
	}}
	db.exec = func(q string, args []any) error {
		if strings.Contains(q, "insert into core_instances") {
			inserted = append([]any{}, args...)
		}
		return nil
	}
	r := Runtime{Pool: db, Docker: docker, Peer: &fakePeer{status: validStatus()}, Project: "test", StateHostDir: "/srv/cores"}
	if err := r.reconcile(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(inserted) != 6 || inserted[5] != deployment {
		t.Fatalf("adopted core lost its deployment identity: args=%v", inserted)
	}
}

func TestAdoptedManagedCoreWithoutDeploymentRecordIsLeftRunning(t *testing.T) {
	id := uuid.NewString()
	docker := &fakeDocker{containers: []Container{{ID: "managed", Names: []string{"/managed"}, State: "running", Labels: map[string]string{RoleLabel: "core", InstanceLabel: id, VersionLabel: "0.0.5", DeploymentLabel: uuid.NewString(), "com.docker.compose.project": "test"}}}}
	db := &fakeDB{row: func(q string, _ []any) fakeRow {
		if strings.Contains(q, "from core_versions where version=$1") {
			return fakeRow{values: []any{"version-id"}}
		}
		if strings.Contains(q, "from core_deployments where id=$1") {
			return fakeRow{values: []any{false}}
		}
		return fakeRow{err: pgx.ErrNoRows}
	}}
	r := Runtime{Pool: db, Docker: docker, Peer: &fakePeer{status: validStatus()}, Project: "test", StateHostDir: "/srv/cores"}
	if err := r.reconcile(context.Background()); err != nil {
		t.Fatal(err)
	}
	if docker.stops != 0 || strings.Contains(strings.Join(db.writes, "\n"), "insert into core_instances") {
		t.Fatalf("core with unknown deployment was adopted or stopped: stops=%d writes=%v", docker.stops, db.writes)
	}
}

func TestOrphanLegacyComposeCoreIsNotStopped(t *testing.T) {
	id := uuid.NewString()
	docker := &fakeDocker{containers: []Container{{ID: "orphan", Name: "/token-ne-core", State: "running", Labels: map[string]string{RoleLabel: "core", InstanceLabel: id, VersionLabel: "0.0.3", "com.docker.compose.project": "test"}}}}
	db := &fakeDB{row: func(q string, _ []any) fakeRow {
		if strings.Contains(q, "exists(select 1 from core_instances where lifecycle_error") {
			return fakeRow{values: []any{false}}
		}
		return fakeRow{err: pgx.ErrNoRows}
	}}
	traffic := &fakeTraffic{}
	r := Runtime{Pool: db, Docker: docker, Caddy: traffic, Project: "test"}
	if err := r.Reconcile(context.Background()); err != nil {
		t.Fatal(err)
	}
	if docker.stops != 0 || len(traffic.last) != 0 {
		t.Fatalf("untracked legacy core was stopped or admitted: stops=%d backends=%v", docker.stops, traffic.last)
	}
}

func TestEnsureCurrentDoesNotDuplicateActiveVersion(t *testing.T) {
	repo := "ghcr.io/ivanli-cn/token-ne-core"
	db := &fakeDB{row: func(q string, _ []any) fakeRow {
		switch {
		case strings.Contains(q, "insert into core_versions("):
			return fakeRow{values: []any{"version-id"}}
		case strings.Contains(q, "from core_versions where version=$1"):
			return fakeRow{values: []any{"version-id", "0.2.0", repo + ":0.2.0", nil, false, 1, 2, 2}}
		case strings.Contains(q, "select exists(") && strings.Contains(q, "core_instances"):
			return fakeRow{values: []any{true}}
		case strings.Contains(q, "select exists(") && strings.Contains(q, "core_deployments"):
			return fakeRow{values: []any{false}}
		}
		return fakeRow{err: pgx.ErrNoRows}
	}}
	docker := &fakeDocker{}
	r := Runtime{Pool: db, Docker: docker, CoreImage: repo, CurrentVersion: "0.2.0"}
	if e := r.EnsureCurrent(context.Background()); e != nil {
		t.Fatal(e)
	}
	if docker.pulls != 0 || len(docker.created) != 0 {
		t.Fatalf("active current version triggered a rollout: pulls=%d created=%d", docker.pulls, len(docker.created))
	}
}

func TestEnsureCurrentDoesNotRetryFailedDeployment(t *testing.T) {
	repo := "ghcr.io/ivanli-cn/token-ne-core"
	db := &fakeDB{row: func(q string, _ []any) fakeRow {
		switch {
		case strings.Contains(q, "from core_versions where version=$1"):
			return fakeRow{values: []any{"version-id", "0.2.0", repo + ":0.2.0", nil, false, 1, 2, 2}}
		case strings.Contains(q, "select exists(") && strings.Contains(q, "core_instances"):
			return fakeRow{values: []any{false}}
		case strings.Contains(q, "state in ('failed','rolled_back')"):
			return fakeRow{values: []any{true}}
		case strings.Contains(q, "select exists(") && strings.Contains(q, "core_deployments"):
			return fakeRow{values: []any{false}}
		}
		return fakeRow{err: pgx.ErrNoRows}
	}}
	docker := &fakeDocker{}
	r := Runtime{Pool: db, Docker: docker, CoreImage: repo, CurrentVersion: "0.2.0"}
	if err := r.EnsureCurrent(context.Background()); err != nil {
		t.Fatal(err)
	}
	if docker.pulls != 0 || len(docker.created) != 0 {
		t.Fatalf("failed current deployment was retried automatically: pulls=%d created=%d", docker.pulls, len(docker.created))
	}
}

func TestCurrentCoreAttemptContextAllowsRegistryPull(t *testing.T) {
	ctx, cancel := currentCoreAttemptContext(context.Background())
	defer cancel()
	deadline, ok := ctx.Deadline()
	if !ok || time.Until(deadline) <= 30*time.Second {
		t.Fatalf("current core attempt budget is too short for a registry pull: deadline=%v ok=%t", deadline, ok)
	}
}

func TestEnsureCurrentRegistersAndDeploysControlPlaneVersion(t *testing.T) {
	repo := "ghcr.io/ivanli-cn/token-ne-core"
	digest := testDigest("5")
	registered := false
	var progress []byte
	created := time.Now().UTC()
	db := &fakeDB{}
	db.row = func(q string, args []any) fakeRow {
		switch {
		case strings.Contains(q, "insert into core_versions("):
			registered = true
			return fakeRow{values: []any{"version-id"}}
		case strings.Contains(q, "from core_versions where version=$1 for share"):
			return fakeRow{values: []any{"version-id", 1, 2, 2}}
		case strings.Contains(q, "from core_versions where version=$1"):
			if !registered {
				return fakeRow{err: pgx.ErrNoRows}
			}
			return fakeRow{values: []any{"version-id", "0.0.5", repo + ":0.0.5", nil, false, 1, 2, 2}}
		case strings.Contains(q, "select exists("):
			return fakeRow{values: []any{false}}
		case strings.Contains(q, "from core_deployments where state not in"):
			return fakeRow{err: pgx.ErrNoRows}
		case strings.Contains(q, "from core_deployments where id=$1"):
			return fakeRow{values: []any{"deployment-id", nil, "0.0.5", "warming", map[string]int{}, progress, nil, created, created}}
		}
		return fakeRow{err: pgx.ErrNoRows}
	}
	db.exec = func(q string, args []any) error {
		if strings.Contains(q, "update core_deployments set progress=$2") {
			progress, _ = args[1].([]byte)
		}
		return nil
	}
	db.rows = func(q string, _ []any) [][]any {
		if strings.Contains(q, "select i.id::text,i.weight,v.id::text") {
			return [][]any{}
		}
		return nil
	}
	docker := &fakeDocker{image: Image{RepoDigests: []string{repo + "@" + digest}}}
	r := Runtime{Pool: db, Docker: docker, CoreImage: repo, CurrentVersion: "0.0.5", CurrentCommit: "release-commit",
		Project: "token-ne", Networks: []string{"edge", "core-control"}, StateHostDir: "/srv/cores", CoreURL: "http://api:8080", Token: "token"}
	if err := r.EnsureCurrent(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(docker.created) != 1 || docker.created[0].Version != "0.0.5" || docker.created[0].Image != repo+"@"+digest || docker.created[0].Deployment == "" {
		t.Fatalf("current release was not deployed as a versioned instance: %#v", docker.created)
	}
	if !registered || docker.pulls != 1 || docker.starts != 1 {
		t.Fatalf("registration/deployment work: registered=%t pulls=%d starts=%d", registered, docker.pulls, docker.starts)
	}
}
