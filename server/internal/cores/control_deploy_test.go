package cores

import (
	"context"
	"encoding/json"
	"errors"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/caddy"
	"github.com/IvanLi-CN/token-ne/server/internal/metrics"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

func TestSnapshotUpstreamBaseURLCanonicalization(t *testing.T) {
	for _, tc := range []struct{ input, want string }{
		{"https://api.example/v1", "https://api.example"},
		{"https://api.example/step_plan/v1/", "https://api.example/step_plan"},
		{"https://api.example/gateway%2Fv1", "https://api.example/gateway%2Fv1"},
		{"https://api.example/gateway%2Fv1/v1", "https://api.example/gateway%2Fv1"},
		{"https://api.example/v1/compatible", "https://api.example/v1/compatible"},
	} {
		if got := normalizeSnapshotUpstreamBaseURL(tc.input); got != tc.want {
			t.Errorf("normalizeSnapshotUpstreamBaseURL(%q) = %q, want %q", tc.input, got, tc.want)
		}
	}
}

func TestSnapshotGenerationStableAcrossRestart(t *testing.T) {
	generations := map[string]generation{}
	db := &fakeDB{}
	db.row = func(q string, args []any) fakeRow {
		switch {
		// The per-instance fingerprint query must be matched before the shared
		// counter, because it also mentions the counter's key in its own name.
		case strings.Contains(q, "select value from system_state where key=$1"):
			key, _ := args[0].(string)
			saved := generations[key]
			if saved.Revision == 0 {
				return fakeRow{err: pgx.ErrNoRows}
			}
			return fakeRow{values: []any{saved}}
		case strings.Contains(q, "core_config_generation"):
			saved := generations["core_config_generation"]
			if saved.Revision == 0 {
				return fakeRow{err: pgx.ErrNoRows}
			}
			return fakeRow{values: []any{saved}}
		case strings.Contains(q, "config_schema_min"):
			return fakeRow{values: []any{2, 2, 1}}
		case strings.Contains(q, "feature_states"):
			return fakeRow{values: []any{[]byte(`false`)}}
		case strings.Contains(q, "jsonb_agg"):
			return fakeRow{values: []any{json.RawMessage(`[]`), json.RawMessage(`[]`), []byte(`[]`), json.RawMessage(`[]`)}}
		case strings.Contains(q, "control_status->'features'"):
			// A core registered before its first heartbeat declares nothing, which
			// keeps every optional capability off.
			return fakeRow{values: []any{json.RawMessage(`[]`)}}
		}
		return fakeRow{err: pgx.ErrNoRows}
	}
	db.exec = func(q string, args []any) error {
		if strings.Contains(q, "insert into system_state") {
			if len(args) == 2 {
				key, _ := args[0].(string)
				generations[key] = args[1].(generation)
			} else {
				generations["core_config_generation"] = args[0].(generation)
			}
		}
		return nil
	}
	s := Snapshots{DB: db, Token: "token", BaseURL: "http://api:8080"}
	id := uuid.NewString()
	first, e := s.Build(context.Background(), id, false)
	if e != nil {
		t.Fatal(e)
	}
	restarted := Snapshots{DB: db, Token: s.Token, BaseURL: s.BaseURL}
	second, e := restarted.Build(context.Background(), id, false)
	if e != nil {
		t.Fatal(e)
	}
	if first.Revision != 1 || first.Hash != second.Hash || string(first.Body) != string(second.Body) {
		t.Fatal("revision/hash changed on restart")
	}
	restarted.Token = "rotated"
	third, e := restarted.Build(context.Background(), id, false)
	if e != nil || third.Revision != 2 {
		t.Fatalf("change did not advance revision: %v", e)
	}
	override, e := restarted.Build(context.Background(), id, true)
	if e != nil {
		t.Fatal(e)
	}
	var body map[string]any
	_ = json.Unmarshal(override.Body, &body)
	if body["allow_unsigned"] != true {
		t.Fatal("override lacks acknowledgement")
	}
}

type fixedSnapshot struct{ snapshot Snapshot }

func (f fixedSnapshot) Build(context.Context, string, bool) (Snapshot, error) { return f.snapshot, nil }
func TestAdmitHealthyZeroAndRejectHash(t *testing.T) {
	s := validStatus()
	snapshot := Snapshot{Revision: 1, Hash: s.Config.Hash, Schema: s.Config.Schema}
	now := time.Now()
	i := instanceRow{ID: s.Instance, Version: s.Version, ContainerID: ptr("container"), State: "running", Weight: 0, Heartbeat: &now, Address: "core:8080"}
	peer := &fakePeer{status: s}
	db := &fakeDB{}
	r := Runtime{Pool: db, Peer: peer, Config: fixedSnapshot{snapshot}}
	pool, e := r.Admit(context.Background(), []instanceRow{i})
	if e != nil || len(pool) != 1 || pool[0].Weight != 0 {
		t.Fatalf("zero warm pool: %v %v", pool, e)
	}
	peer.status.Config.Hash = Hash([]byte("wrong"))
	pool, e = r.Admit(context.Background(), []instanceRow{i})
	if e != nil || len(pool) != 0 || peer.pushes != 1 {
		t.Fatalf("hash gate: %v %v", pool, e)
	}
	peer.status = s
	peer.status.Config.Override = ptr(true)
	peer.pushErr = ErrOverride
	pool, e = r.Admit(context.Background(), []instanceRow{i})
	if len(pool) != 0 || !errors.Is(e, ErrOverride) {
		t.Fatalf("override gate: %v %v", pool, e)
	}
}

func TestDrainDoesNotCompleteWithPendingSpool(t *testing.T) {
	id := uuid.NewString()
	p := progress{From: map[string]int{"old": 100}, To: map[string]int{"new": 100}, Deadline: 1800}
	raw, _ := json.Marshal(p)
	now := time.Now()
	i := instanceRow{ID: "old", State: "draining", DrainStarted: ptr(now.Add(-time.Minute)), Observed: &now, Spool: ptr(int64(1)), ZeroSamples: 3}
	db := &fakeDB{row: func(string, []any) fakeRow { return fakeRow{values: []any{"draining_old", raw}} }, rows: func(string, []any) [][]any { return [][]any{instanceValues(i)} }}
	docker := &fakeDocker{}
	r := Runtime{Pool: db, Docker: docker}
	if e := r.finishDrain(context.Background(), id, 1800); e != nil {
		t.Fatal(e)
	}
	if docker.stops != 0 || len(db.writes) != 0 {
		t.Fatal("premature completion", db.writes)
	}
	i.DrainStarted = ptr(now.Add(-time.Hour))
	if e := r.finishDrain(context.Background(), id, 1800); !errors.Is(e, ErrConflict) {
		t.Fatalf("missing timeout: %v", e)
	}
	if !strings.Contains(strings.Join(db.writes, "\n"), "state='failed'") {
		t.Fatal("timeout not persisted")
	}
}

type fakeTraffic struct {
	calls int
	last  []caddy.Backend
	err   error
}

func (f *fakeTraffic) Apply(_ context.Context, pool []caddy.Backend, _ bool) error {
	f.calls++
	f.last = pool
	return f.err
}
func TestTrafficApplyAndHeartbeatExportCoreMetrics(t *testing.T) {
	registry := metrics.New()
	db := &fakeDB{row: func(q string, _ []any) fakeRow {
		switch {
		case strings.Contains(q, "for update of i"):
			return fakeRow{values: []any{"0.1.0"}}
		case strings.Contains(q, "heartbeat_sent_at"):
			return fakeRow{values: []any{nil}}
		case strings.Contains(q, "config_revision_desired"):
			return fakeRow{values: []any{nil, nil, nil, nil, nil}}
		case strings.Contains(q, "exists"):
			return fakeRow{values: []any{false}}
		}
		return fakeRow{err: pgx.ErrNoRows}
	}}
	traffic := &fakeTraffic{err: errors.New("caddy reload failed")}
	r := Runtime{Pool: db, Caddy: traffic, Metrics: registry}
	if e := r.ApplyTraffic(context.Background(), false); e == nil {
		t.Fatal("failed Caddy apply was not propagated")
	}
	traffic.err = nil
	s := validStatus()
	messageID, _ := uuid.NewV7()
	h := Heartbeat{Protocol: 1, ID: messageID.String(), SentAt: time.Now().UTC(), Type: "heartbeat", Status: s}
	if e := r.Heartbeat(context.Background(), s.Instance, h); e != nil {
		t.Fatal(e)
	}
	page := httptest.NewRecorder()
	req := httptest.NewRequest("GET", "/metrics", nil)
	req.Header.Set("Authorization", "Bearer secret")
	registry.Handler("secret", staticCores{instance: s.Instance})(page, req)
	body := page.Body.String()
	for _, want := range []string{
		`token_ne_caddy_apply_total{result="error"} 1`,
		`token_ne_caddy_apply_total{result="success"} 1`,
		`token_ne_core_config_source{version="0.1.0",instance="` + s.Instance + `",source="control_plane"} 1`,
		`token_ne_core_config_override_active{version="0.1.0",instance="` + s.Instance + `"} 0`,
	} {
		if !strings.Contains(body, want) {
			t.Fatalf("missing %s in metrics output: %s", want, body)
		}
	}
}

func TestCaddyMetricIgnoresCleanupFailure(t *testing.T) {
	db := &fakeDB{
		row: func(q string, _ []any) fakeRow {
			if strings.Contains(q, "exists") {
				return fakeRow{values: []any{true}}
			}
			return fakeRow{err: pgx.ErrNoRows}
		},
		exec: func(q string, _ []any) error {
			if strings.Contains(q, "lifecycle_error=null") {
				return errors.New("cleanup failed")
			}
			return nil
		},
	}
	registry := metrics.New()
	r := Runtime{Pool: db, Caddy: &fakeTraffic{}, Metrics: registry}
	if e := r.ApplyTraffic(context.Background(), false); e == nil {
		t.Fatal("cleanup failure was not propagated")
	}
	page := httptest.NewRecorder()
	req := httptest.NewRequest("GET", "/metrics", nil)
	req.Header.Set("Authorization", "Bearer secret")
	registry.Handler("secret", staticCores{instance: uuid.NewString()})(page, req)
	body := page.Body.String()
	if !strings.Contains(body, `token_ne_caddy_apply_total{result="success"} 1`) {
		t.Fatalf("successful Caddy apply was not recorded: %s", body)
	}
	if strings.Contains(body, `token_ne_caddy_apply_total{result="error"}`) {
		t.Fatalf("database cleanup failure was classified as Caddy failure: %s", body)
	}
}

type staticCores struct{ instance string }

func (s staticCores) UsageMetricCores(context.Context) ([]metrics.Core, error) {
	return []metrics.Core{{Version: "0.1.0", Instance: s.instance, State: "running"}}, nil
}

func (staticCores) UsageMetricPool() map[string]int32 { return nil }

func TestReadPolicyKeepsLastValidOnInvalidFile(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "status-rewrite.yaml")
	s := &Snapshots{PolicyPath: path}
	fromFile := s.readPolicy(policy{})
	if fromFile.Source != "default" || !fromFile.valid() {
		t.Fatalf("missing file must fall back to the built-in policy: %+v", fromFile)
	}
	valid, e := os.ReadFile("../../../config/status-rewrite.yaml")
	if e != nil {
		t.Fatal(e)
	}
	if e = os.WriteFile(path, valid, 0o644); e != nil {
		t.Fatal(e)
	}
	accepted := s.readPolicy(fromFile)
	if accepted.Source != "file" || accepted.Hash != Hash(valid) {
		t.Fatalf("valid file not published: %+v", accepted)
	}
	if e = os.WriteFile(path, []byte("schema_version: 1\nenabled: true\nrules: [{\n"), 0o644); e != nil {
		t.Fatal(e)
	}
	kept := s.readPolicy(accepted)
	if kept.Hash != accepted.Hash || kept.Source != "file" {
		t.Fatalf("invalid file replaced the last valid policy: %+v", kept)
	}
	if e = os.Remove(path); e != nil {
		t.Fatal(e)
	}
	deleted := s.readPolicy(accepted)
	if deleted.Hash != accepted.Hash || deleted.Source != "file" {
		t.Fatalf("deleted file replaced the last valid policy: %+v", deleted)
	}
	emptyPath := (&Snapshots{}).readPolicy(accepted)
	if emptyPath.Hash != accepted.Hash || emptyPath.Source != "file" {
		t.Fatalf("empty policy path replaced the last valid policy: %+v", emptyPath)
	}
}

func TestSnapshotHonoursStreamUsageInjectionSwitch(t *testing.T) {
	features := func(injection, stored *bool) map[string]any {
		db := &fakeDB{}
		db.row = func(q string, _ []any) fakeRow {
			switch {
			case strings.Contains(q, "core_config_generation"):
				return fakeRow{err: pgx.ErrNoRows}
			case strings.Contains(q, "config_schema_min"):
				return fakeRow{values: []any{2, 2, 1}}
			case strings.Contains(q, "jsonb_agg"):
				return fakeRow{values: []any{json.RawMessage(`[]`), json.RawMessage(`[]`), []byte(`[]`), json.RawMessage(`[]`)}}
			case strings.Contains(q, "feature_states"):
				return fakeRow{values: []any{[]byte(`false`)}}
			case strings.Contains(q, "control_status->'features'"):
				return fakeRow{values: []any{json.RawMessage(`[]`)}}
			case strings.Contains(q, "stream_usage_injection") && stored != nil:
				return fakeRow{values: []any{*stored}}
			}
			return fakeRow{err: pgx.ErrNoRows}
		}
		s := Snapshots{DB: db, Token: "token", BaseURL: "http://api:8080", StreamUsageInjection: injection}
		snapshot, e := s.Build(context.Background(), uuid.NewString(), false)
		if e != nil {
			t.Fatal(e)
		}
		var body struct {
			Features map[string]any `json:"features"`
		}
		if e = json.Unmarshal(snapshot.Body, &body); e != nil {
			t.Fatal(e)
		}
		return body.Features
	}
	if got := features(nil, nil)["stream_usage_injection"]; got != true {
		t.Fatalf("default snapshot disabled stream usage injection: %v", got)
	}
	disabled := false
	if got := features(&disabled, nil)["stream_usage_injection"]; got != false {
		t.Fatalf("snapshot ignored the disabled switch: %v", got)
	}
	if got := features(&disabled, nil)["status_rewrite"]; got != true {
		t.Fatalf("policy-driven feature changed with the injection switch: %v", got)
	}
	enabled := true
	if got := features(&enabled, &disabled)["stream_usage_injection"]; got != false {
		t.Fatalf("stored switch did not override the deployment default: %v", got)
	}
}

func TestRollbackRestoresOldAndZerosNew(t *testing.T) {
	now := time.Now()
	oldStatus := validStatus()
	newStatus := validStatus()
	oldStatus.Instance = "old"
	newStatus.Instance = "new"
	old := instanceRow{ID: "old", Version: oldStatus.Version, State: "running", Address: "old:8080", Weight: 10, ContainerID: ptr("old"), Heartbeat: &now}
	fresh := instanceRow{ID: "new", Version: newStatus.Version, State: "running", Address: "new:8080", Weight: 90, ContainerID: ptr("new"), Heartbeat: &now}
	p := progress{From: map[string]int{"old": 100}, To: map[string]int{"new": 100}}
	raw, _ := json.Marshal(p)
	db := &fakeDB{row: func(q string, _ []any) fakeRow {
		if strings.Contains(q, "exists") {
			return fakeRow{values: []any{false}}
		}
		return fakeRow{values: []any{"shifting", raw}}
	}, rows: func(string, []any) [][]any { return [][]any{instanceValues(old), instanceValues(fresh)} }}
	db.exec = func(q string, a []any) error {
		if strings.Contains(q, "set weight=$2") {
			if a[0] == "old" {
				old.Weight = a[1].(int)
			} else {
				fresh.Weight = a[1].(int)
			}
		}
		return nil
	}
	peer := &fakePeer{status: oldStatus}
	traffic := &fakeTraffic{}
	docker := &fakeDocker{}
	r := Runtime{Pool: db, Docker: docker, Peer: peer, Caddy: traffic, Config: fixedSnapshot{Snapshot{Revision: 1, Hash: oldStatus.Config.Hash, Schema: oldStatus.Config.Schema}}}
	if e := r.Rollback(context.Background(), uuid.NewString(), "operator"); e != nil {
		t.Fatal(e)
	}
	if old.Weight != 100 || fresh.Weight != 0 || traffic.calls == 0 {
		t.Fatal("rollback traffic not restored")
	}
	// Rollback reuses the images that are already present; it never refreshes a
	// registry tag, because the baseline must be reproducible.
	if docker.pulls != 0 || docker.inspects != 0 || len(docker.created) != 0 {
		t.Fatalf("rollback touched images: pulls=%d inspects=%d created=%d", docker.pulls, docker.inspects, len(docker.created))
	}
}
