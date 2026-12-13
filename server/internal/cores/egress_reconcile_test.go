package cores

import (
	"context"
	"encoding/json"
	"errors"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/auth"
	"github.com/IvanLi-CN/token-ne/server/internal/metrics"
	"github.com/IvanLi-CN/token-ne/server/internal/store"
	"github.com/IvanLi-CN/token-ne/server/internal/xray"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// A non-declaring core with weight never reaches Caddy once a bound upstream
// exists, and the reason is persisted.
func TestAdmitDeniesWeightForNonDeclaringCore(t *testing.T) {
	status := validStatus()
	status.Features = append([]string{}, coreFeaturesOnly...)
	now := time.Now()
	instance := instanceRow{ID: status.Instance, Version: status.Version, ContainerID: ptr("container"),
		State: "running", Weight: 100, Heartbeat: &now, Address: "core:8080"}
	db := &fakeDB{}
	r := Runtime{Pool: db, Peer: &fakePeer{status: status},
		Config: fixedSnapshot{Snapshot{Revision: 1, Hash: status.Config.Hash, Schema: status.Config.Schema, ProxyBound: true}}}
	pool, err := r.Admit(context.Background(), []instanceRow{instance})
	if len(pool) != 0 {
		t.Fatalf("non-declaring core admitted: %+v", pool)
	}
	if !errors.Is(err, ErrFeature) {
		t.Fatalf("admission error = %v, want ErrFeature", err)
	}
	writes := strings.Join(db.writes, "\n")
	if !strings.Contains(writes, "lifecycle_error='egress proxy bindings require the egress_proxy capability'") {
		t.Fatalf("denial reason not recorded: %v", db.writes)
	}
	// A declaring core is admitted under the same snapshot shape.
	status.Features = append([]string{}, egressDeclared...)
	r.Peer = &fakePeer{status: status}
	if pool, err = r.Admit(context.Background(), []instanceRow{instance}); err != nil || len(pool) != 1 {
		t.Fatalf("declaring core denied: %v %v", pool, err)
	}
	// Without a bound upstream the same core keeps its weight.
	r.Config = fixedSnapshot{Snapshot{Revision: 1, Hash: status.Config.Hash, Schema: status.Config.Schema}}
	status.Features = append([]string{}, coreFeaturesOnly...)
	r.Peer = &fakePeer{status: status}
	if pool, err = r.Admit(context.Background(), []instanceRow{instance}); err != nil || len(pool) != 1 {
		t.Fatalf("unbound deployment denied: %v %v", pool, err)
	}
}

// The reconcile loop hands Xray the full target set and persists the projection,
// and it never treats an unreachable Xray as a per-profile failure.
func TestReconcileEgressPersistsProjection(t *testing.T) {
	profile := store.EgressProxy{ID: egressProfileID, Protocol: "vmess", Server: "proxy.example.test", Port: 443,
		Transport: json.RawMessage(`{}`), TLS: json.RawMessage(`{"mode":"tls"}`), Enabled: true, Effective: true,
		RuntimeState: "ready", InboundPort: egressInboundPort}
	repo := &store.Store{Pool: &egressStoreDB{profiles: []store.EgressProxy{profile}}}
	engine := &egressFakeReconciler{summary: xray.Summary{Results: []xray.Result{{
		ProfileID: egressProfileID, Status: xray.StatusSwapping, Phase: xray.PhaseRouteStaged,
		Error: "route not confirmed", EffectiveEnabled: true,
	}}}}
	r := Runtime{DB: repo, Egress: engine, Master: make([]byte, 32)}
	if err := r.ReconcileEgress(context.Background()); err != nil {
		t.Fatal(err)
	}
	if engine.calls != 1 || len(engine.targets) != 1 {
		t.Fatalf("engine calls=%d targets=%d", engine.calls, len(engine.targets))
	}
	target := engine.targets[0]
	if !target.PreviouslyEffectiveEnabled || !target.Desired.Profile.Enabled || target.Desired.Profile.InboundPort != egressInboundPort {
		t.Fatalf("target projection = %+v", target)
	}
	if target.Desired.Credentials.UUID != "" {
		t.Fatal("credentials leaked into the assertion path")
	}
	writes := strings.Join(repo.Pool.(*egressStoreDB).writes, "\n")
	if !strings.Contains(writes, "update egress_proxies set runtime_state=$2,swap_phase=$3,last_error=$4") {
		t.Fatalf("state projection not written: %v", writes)
	}

	// Unreachable Xray keeps each profile's stored state and never restarts it.
	unreachable := &egressFakeReconciler{summary: xray.Summary{Unreachable: true, Error: "xray api unreachable"}}
	repo.Pool.(*egressStoreDB).writes = nil
	r.Egress = unreachable
	if err := r.ReconcileEgress(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(repo.Pool.(*egressStoreDB).writes) != 0 {
		t.Fatalf("unreachable Xray wrote state: %v", repo.Pool.(*egressStoreDB).writes)
	}
}

// egressStoreDB is the minimal store.DB the reconcile test needs: it serves the
// profile rows and records the state writes and audit rows.
type egressStoreDB struct {
	store.DB
	profiles []store.EgressProxy
	writes   []string
}

func (d *egressStoreDB) Query(_ context.Context, q string, _ ...any) (pgx.Rows, error) {
	if !strings.Contains(q, "from egress_proxies") {
		return &fakeRows{}, nil
	}
	data := make([][]any, 0, len(d.profiles))
	for _, p := range d.profiles {
		var swapPhase *string
		var inboundPort *int
		if p.HasInboundPort || p.InboundPort > 0 {
			port := p.InboundPort
			inboundPort = &port
		}
		source, state := p.Source, p.SourceState
		if source == "" {
			source = "manual"
		}
		if state == "" {
			state = "active"
		}
		data = append(data, []any{p.ID, p.Name, source, p.SubscriptionID, p.NodeKey, p.SourceName, state, p.LastSeenAt,
			p.Protocol, p.Server, p.Port, string(p.Transport), string(p.TLS),
			p.Enabled, p.RuntimeState, swapPhase, inboundPort, p.LastError, p.Created, p.Updated,
			p.RetiredAt, p.RetiredBy, p.RetireReason, p.Ciphertext, p.Nonce})
	}
	return &fakeRows{data: data}, nil
}

func (d *egressStoreDB) QueryRow(_ context.Context, q string, _ ...any) pgx.Row {
	if strings.Contains(q, "credentials_ciphertext,credentials_nonce") {
		return fakeRow{err: pgx.ErrNoRows}
	}
	return fakeRow{err: pgx.ErrNoRows}
}

func (d *egressStoreDB) Exec(_ context.Context, q string, _ ...any) (pgconn.CommandTag, error) {
	d.writes = append(d.writes, q)
	return pgconn.NewCommandTag("UPDATE 1"), nil
}

func (d *egressStoreDB) Begin(context.Context) (pgx.Tx, error) {
	return &egressStoreTx{db: d}, nil
}

type egressStoreTx struct {
	pgx.Tx
	db *egressStoreDB
}

func (t *egressStoreTx) Exec(c context.Context, q string, a ...any) (pgconn.CommandTag, error) {
	return t.db.Exec(c, q, a...)
}
func (t *egressStoreTx) QueryRow(c context.Context, q string, a ...any) pgx.Row {
	return t.db.QueryRow(c, q, a...)
}
func (t *egressStoreTx) Query(c context.Context, q string, a ...any) (pgx.Rows, error) {
	return t.db.Query(c, q, a...)
}
func (t *egressStoreTx) Commit(context.Context) error   { return nil }
func (t *egressStoreTx) Rollback(context.Context) error { return nil }

// revisionHarness rebuilds a snapshot across a mutable profile world so the
// computed-value revision trigger can be observed directly.
type revisionHarness struct {
	// saved mirrors system_state: the shared counter plus one fingerprint per
	// instance, because two instances can legitimately publish different bodies.
	saved map[string]generation
	// instance is fixed so repeated builds describe the same core.
	instance string
	db       *fakeDB
	world    *egressWorld
	// egressQuery is the SQL the projection ran; the revision can only follow
	// the columns it reads.
	egressQuery string
}

func newRevisionHarness(world egressWorld) *revisionHarness {
	h := &revisionHarness{world: &world, saved: map[string]generation{}, instance: uuid.NewString()}
	db := &fakeDB{}
	db.row = func(q string, args []any) fakeRow {
		switch {
		case strings.Contains(q, "core_config_generation"):
			// The shared counter query filters on the literal key, so it carries
			// no argument; the per-instance fingerprint query carries its key as
			// $1 and must be matched on that, not on the literal.
			key := "core_config_generation"
			if len(args) > 0 {
				key, _ = args[0].(string)
			}
			value, ok := h.saved[key]
			if !ok || value.Revision == 0 {
				return fakeRow{err: pgx.ErrNoRows}
			}
			return fakeRow{values: []any{value}}
		case strings.Contains(q, "select value from system_state where key=$1"):
			key, _ := args[0].(string)
			value, ok := h.saved[key]
			if !ok || value.Revision == 0 {
				return fakeRow{err: pgx.ErrNoRows}
			}
			return fakeRow{values: []any{value}}
		case strings.Contains(q, "config_schema_min"):
			return fakeRow{values: []any{2, 2, 1}}
		case strings.Contains(q, "control_status->'features'"):
			raw, _ := json.Marshal(egressDeclared)
			return fakeRow{values: []any{json.RawMessage(raw)}}
		case strings.Contains(q, "jsonb_agg"):
			keys, models, entries, capabilities := egressSnapshotRows(*h.world)
			return fakeRow{values: []any{keys, models, entries, capabilities}}
		}
		return fakeRow{err: pgx.ErrNoRows}
	}
	db.rows = func(q string, _ []any) [][]any {
		if strings.Contains(q, "from egress_proxies") {
			h.egressQuery = q
			if strings.Contains(q, "retired_at is not null") {
				return nil
			}
			return [][]any{{h.world.proxyID, h.world.enabled, h.world.proxyState, h.world.inbound}}
		}
		return nil
	}
	db.exec = func(q string, args []any) error {
		if strings.Contains(q, "insert into system_state") {
			// Two arguments means the per-instance fingerprint; one means the
			// shared counter the wire revision comes from.
			if len(args) == 2 {
				key, _ := args[0].(string)
				h.saved[key] = args[1].(generation)
			} else {
				h.saved["core_config_generation"] = args[0].(generation)
			}
		}
		return nil
	}
	h.db = db
	return h
}

func (h *revisionHarness) build(t *testing.T) int64 {
	t.Helper()
	s := Snapshots{DB: h.db, Master: make([]byte, 32), Token: "token", BaseURL: "http://api:8080"}
	snapshot, err := s.Build(context.Background(), h.instance, false)
	if err != nil {
		t.Fatal(err)
	}
	return snapshot.Revision
}

// The revision follows only the computed values: enabled and the endpoint.
// ready <-> swapping keeps enabled true, and server/credential edits never move
// the internal endpoint, so none of them may bump it.
func TestSnapshotRevisionFollowsOnlyComputedEgressValues(t *testing.T) {
	h := newRevisionHarness(egressWorld{proxyID: egressProfileID, proxyState: "ready", enabled: true, inbound: egressInboundPort, bound: true})
	base := h.build(t)

	// ready -> swapping -> ready: enabled stays true, so no revision.
	h.world.proxyState = "swapping"
	if got := h.build(t); got != base {
		t.Fatalf("swapping bumped the revision: %d != %d", got, base)
	}
	h.world.proxyState = "ready"
	if got := h.build(t); got != base {
		t.Fatalf("returning to ready bumped the revision: %d != %d", got, base)
	}
	// A credential edit changes neither the endpoint nor the eligibility. The
	// proof is that the projection cannot see one: it reads the eligibility and
	// the inbound port only, never a credential, transport, TLS or server column.
	for _, absent := range []string{"credentials", "transport", "tls", "server"} {
		if strings.Contains(h.egressQuery, absent) {
			t.Fatalf("egress projection reads %q, so editing it could bump the revision: %s", absent, h.egressQuery)
		}
	}

	// enabled true -> false (runtime leaves the live states).
	h.world.proxyState = "degraded"
	disabled := h.build(t)
	if disabled <= base {
		t.Fatalf("enabled flip did not bump the revision: %d", disabled)
	}
	// enabled false -> true.
	h.world.proxyState = "ready"
	back := h.build(t)
	if back <= disabled {
		t.Fatalf("re-enable did not bump the revision: %d", back)
	}
	// The endpoint changing bumps it even while enabled stays true.
	h.world.inbound = egressInboundPort + 1
	moved := h.build(t)
	if moved <= back {
		t.Fatalf("endpoint change did not bump the revision: %d", moved)
	}
	// A repeat build of an unchanged world is stable.
	if got := h.build(t); got != moved {
		t.Fatalf("stable world bumped the revision: %d != %d", got, moved)
	}
}

// TestSnapshotEgressProjectionIntegration proves the projection against the
// real schema. It drives egressSection inside a transaction instead of Build:
// Build aggregates every upstream row in the database, and a shared test database
// holds fixtures encrypted with another master key, so a full Build there proves
// nothing about this projection.
func TestSnapshotEgressProjectionIntegration(t *testing.T) {
	dsn := os.Getenv("TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("TEST_DATABASE_URL not set")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	s, err := store.Open(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)

	suffix := uuid.NewString()[:8]
	instance, version, profileID, upstreamID := uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString()
	full := `["chat_completions","responses","embeddings","stream_usage_injection","status_rewrite","egress_proxy"]`
	old := `["chat_completions","responses","embeddings","stream_usage_injection","status_rewrite"]`
	if _, err = s.Pool.Exec(ctx, "insert into core_versions(id,version,image_ref,protocol_version,config_schema_min,config_schema_max) values($1,$2,'image',1,2,2)", version, "v-"+suffix); err != nil {
		t.Fatal(err)
	}
	if _, err = s.Pool.Exec(ctx, `insert into core_instances(id,version_id,container_id,container_name,address,state,control_status)
 values($1,$2,$3,$4,$5,'running',$6::jsonb)`, instance, version, "container-"+suffix, "core-"+suffix, "core-"+suffix+":8080", `{"features":`+full+`}`); err != nil {
		t.Fatal(err)
	}
	if _, err = s.Pool.Exec(ctx, `insert into egress_proxies(id,name,protocol,server,port,inbound_port,enabled,runtime_state)
 values($1,$2,'vmess','proxy.example.test',443,15901,true,'ready')`, profileID, "egress-"+suffix); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		cleanupCtx, cleanupCancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cleanupCancel()
		for _, step := range []string{
			"delete from egress_proxies where id='" + profileID + "'",
			"delete from core_instances where id='" + instance + "'",
			"delete from core_versions where id='" + version + "'",
		} {
			if _, execErr := s.Pool.Exec(cleanupCtx, step); execErr != nil {
				t.Logf("cleanup %q: %v", step, execErr)
			}
		}
	})

	// boundBody is the pre-gate snapshot state: one bound upstream, its
	// capability relation, plus an unrelated direct upstream.
	boundBody := func() configBody {
		caps := json.RawMessage(`[{"upstream_id":"` + upstreamID + `","upstream_model_id":"upstream-gpt-4o","model_id":"gpt-4o","enabled":true},{"upstream_id":"` + egressOtherID + `","upstream_model_id":"other-gpt-4o","model_id":"gpt-4o","enabled":true}]`)
		return configBody{
			Features:     map[string]bool{},
			Upstreams:    []boundUpstream{{upstream: upstream{ID: upstreamID}, EgressProxyID: ptr(profileID)}, {upstream: upstream{ID: egressOtherID}}},
			Capabilities: caps,
		}
	}
	snapshots := &Snapshots{DB: s.Pool, Master: make([]byte, 32), Token: "token", BaseURL: "http://api:8080"}

	// A declaring core receives the profile with the computed effective value.
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	body := boundBody()
	bound, err := snapshots.egressSection(ctx, tx, instance, &body)
	tx.Rollback(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if !bound || len(body.EgressProxies) != 1 || body.EgressProxies[0].ID != profileID || !body.EgressProxies[0].Enabled {
		t.Fatalf("declaring projection = %+v", body.EgressProxies)
	}
	if body.EgressProxies[0].Endpoint != "socks5h://xray:15901" {
		t.Fatalf("endpoint = %q", body.EgressProxies[0].Endpoint)
	}
	var relations []struct {
		UpstreamID string `json:"upstream_id"`
	}
	if err = json.Unmarshal(body.Capabilities, &relations); err != nil {
		t.Fatal(err)
	}
	if len(body.Upstreams) != 2 || len(relations) != 2 {
		t.Fatalf("declaring core lost an upstream: %+v / %+v", body.Upstreams, relations)
	}

	// An effectively disabled profile stays listed with enabled=false.
	if _, err = s.Pool.Exec(ctx, "update egress_proxies set runtime_state='degraded' where id=$1", profileID); err != nil {
		t.Fatal(err)
	}
	tx, err = s.Pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	body = boundBody()
	if _, err = snapshots.egressSection(ctx, tx, instance, &body); err != nil {
		tx.Rollback(ctx)
		t.Fatal(err)
	}
	tx.Rollback(ctx)
	if len(body.EgressProxies) != 1 || body.EgressProxies[0].Enabled {
		t.Fatalf("degraded profile = %+v", body.EgressProxies)
	}

	// A non-declaring core loses the upstream, its relation and every egress
	// field; the direct upstream survives.
	if _, err = s.Pool.Exec(ctx, "update core_instances set control_status=$2::jsonb where id=$1", instance, `{"features":`+old+`}`); err != nil {
		t.Fatal(err)
	}
	tx, err = s.Pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	body = boundBody()
	bound, err = snapshots.egressSection(ctx, tx, instance, &body)
	tx.Rollback(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if !bound || len(body.EgressProxies) != 0 {
		t.Fatalf("non-declaring core projection = %+v", body.EgressProxies)
	}
	if len(body.Upstreams) != 1 || body.Upstreams[0].ID != egressOtherID {
		t.Fatalf("non-declaring upstreams = %+v", body.Upstreams)
	}
	var caps []struct {
		UpstreamID string `json:"upstream_id"`
	}
	if err = json.Unmarshal(body.Capabilities, &caps); err != nil {
		t.Fatal(err)
	}
	if len(caps) != 1 || caps[0].UpstreamID != egressOtherID {
		t.Fatalf("non-declaring relations = %+v", caps)
	}
}

// The reconcile pass is the only place that knows both the outcome and the
// persisted projection, so it must publish the metrics the PRD asks for. A
// missing call would leave the Grafana panels empty with no failing test.
func TestReconcileEgressPublishesMetrics(t *testing.T) {
	profile := store.EgressProxy{ID: egressProfileID, Protocol: "vmess", Server: "proxy.example.test", Port: 443,
		Transport: json.RawMessage(`{}`), TLS: json.RawMessage(`{"mode":"tls"}`), Enabled: true, Effective: true,
		RuntimeState: "ready", InboundPort: egressInboundPort}
	repo := &store.Store{Pool: &egressStoreDB{profiles: []store.EgressProxy{profile}}}
	engine := &egressFakeReconciler{summary: xray.Summary{Results: []xray.Result{
		{ProfileID: egressProfileID, Status: xray.StatusDegraded, Error: "rejected", EffectiveEnabled: false},
	}}}
	registry := metrics.New()
	r := Runtime{DB: repo, Egress: engine, Master: make([]byte, 32), Metrics: registry}
	if err := r.ReconcileEgress(context.Background()); err != nil {
		t.Fatal(err)
	}
	page := httptest.NewRecorder()
	req := httptest.NewRequest("GET", "/metrics", nil)
	req.Header.Set("Authorization", "Bearer token")
	registry.Handler("token", nil)(page, req)
	body := page.Body.String()
	for _, want := range []string{
		`token_ne_xray_reconcile_total{result="rejected"} 1`,
		`token_ne_egress_proxy_state{state="degraded"} 1`,
	} {
		if !strings.Contains(body, want) {
			t.Fatalf("missing %s in %s", want, body)
		}
	}

	// An unreachable Xray is its own outcome and must not be counted as a
	// per-profile rejection.
	unreachableRegistry := metrics.New()
	r.Metrics = unreachableRegistry
	r.Egress = &egressFakeReconciler{summary: xray.Summary{Unreachable: true, Error: "down"}}
	if err := r.ReconcileEgress(context.Background()); err != nil {
		t.Fatal(err)
	}
	page = httptest.NewRecorder()
	unreachableRegistry.Handler("token", nil)(page, req)
	if !strings.Contains(page.Body.String(), `token_ne_xray_reconcile_total{result="unreachable"} 1`) {
		t.Fatalf("unreachable outcome missing: %s", page.Body.String())
	}
}

// Two instances can legitimately build different bodies from the same database:
// a core that does not declare egress_proxy gets the proxy-bound upstreams
// removed. A single shared fingerprint made such a fleet bump the revision on
// every pass (A publishes, B does not match A, B publishes, A no longer matches
// B, ...), which pushed a new revision to every core every few seconds.
func TestMixedFleetDoesNotChurnTheRevision(t *testing.T) {
	// One shared system_state (one database), two independent worlds: A declares
	// egress_proxy and sees the bound upstream, B does not and sees it removed.
	shared := map[string]generation{}
	a := newRevisionHarness(egressWorld{proxyID: egressProfileID, proxyState: "ready", enabled: true, inbound: egressInboundPort, bound: true})
	a.saved = shared
	b := newRevisionHarness(egressWorld{proxyID: egressProfileID, proxyState: "ready", enabled: true, inbound: egressInboundPort, bound: true})
	b.saved = shared

	a1 := a.build(t)
	b1 := b.build(t)
	// Alternating builds of unchanged worlds must not move either revision.
	for range 3 {
		if got := a.build(t); got != a1 {
			t.Fatalf("instance A revision churned: %d != %d", got, a1)
		}
		if got := b.build(t); got != b1 {
			t.Fatalf("instance B revision churned: %d != %d", got, b1)
		}
	}
	// A real change bumps the instance that caused it and leaves the other alone.
	b.world.proxyState = "degraded"
	b2 := b.build(t)
	if b2 <= b1 {
		t.Fatalf("a real change did not bump B: %d", b2)
	}
	if got := a.build(t); got != a1 {
		t.Fatalf("B's change bumped A: %d != %d", got, a1)
	}
}

// buildFor builds with the second harness but a fixed instance id, so the two
// harnesses model two distinct cores sharing one database.
func buildFor(t *testing.T, h *revisionHarness, instance string) int64 {
	t.Helper()
	db := h.db
	s := Snapshots{DB: db, Master: make([]byte, 32), Token: "token", BaseURL: "http://api:8080"}
	snapshot, err := s.Build(context.Background(), instance, false)
	if err != nil {
		t.Fatal(err)
	}
	return snapshot.Revision
}

// A rolling upgrade keeps an older core serving while the rest move on. The
// publisher must render each instance the shape it declared; if it demanded one
// constant, the older half of the fleet would be dropped from Caddy and the
// service would lose capacity for the whole window.
func TestMixedFleetGetsTheShapeEachCoreDeclares(t *testing.T) {
	dsn := os.Getenv("TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("TEST_DATABASE_URL not set")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	s, err := store.Open(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)

	suffix := uuid.NewString()[:8]
	v1Instance, v2Instance := uuid.NewString(), uuid.NewString()
	v1Version, v2Version := uuid.NewString(), uuid.NewString()
	v4Instance, v4Version := uuid.NewString(), uuid.NewString()
	upstreamID := uuid.NewString()
	modelID := "mix-" + suffix
	if _, err = s.Pool.Exec(ctx, "insert into core_versions(id,version,image_ref,protocol_version,config_schema_min,config_schema_max) values($1,$2,'image',1,1,1),($3,$4,'image',1,3,3),($5,$6,'image',1,2,4)",
		v1Version, "v1-"+suffix, v2Version, "v3-"+suffix, v4Version, "v4-"+suffix); err != nil {
		t.Fatal(err)
	}
	// Declare every capability the snapshot may carry. The shared test database can
	// hold route rules written by other tests, and admission rejects a body whose
	// content the instance did not claim — so a short feature list here would make
	// this test fail depending on what ran before it.
	declared := `{"features":["chat_completions","responses","embeddings","stream_usage_injection","status_rewrite","model_name_routing","upstream_model_policy","egress_proxy"]}`
	if _, err = s.Pool.Exec(ctx, `insert into core_instances(id,version_id,container_id,container_name,address,state,control_status) values
 ($1,$2,$3,$4,$5,'running',$7::jsonb),($6,$8,$9,$10,$11,'running',$7::jsonb),($12,$13,$14,$15,$16,'running',$7::jsonb)`,
		v1Instance, v1Version, "c1-"+suffix, "core1-"+suffix, "core1-"+suffix+":8080",
		v2Instance, declared, v2Version, "c2-"+suffix, "core2-"+suffix, "core2-"+suffix+":8080",
		v4Instance, v4Version, "c4-"+suffix, "core4-"+suffix, "core4-"+suffix+":8080"); err != nil {
		t.Fatal(err)
	}
	if _, err = s.Pool.Exec(ctx, `with l as (insert into price_ledgers(id,name) values(gen_random_uuid(),$1) returning id),
b as (insert into model_price_ledger_bindings(id,model_id,ledger_id,effective_at) select gen_random_uuid(),$1,l.id,'0001-01-01 00:00:00+00'::timestamptz from l),
r as (insert into price_revisions(id,ledger_id,scope,source,locked) select gen_random_uuid(),l.id,'global','manual',false from l returning id)
insert into models(model_id,enabled,billing_revision_id,price_ledger_id,price_ledger_bound_at)
select $1,true,r.id,l.id,'0001-01-01 00:00:00+00'::timestamptz from r,l`, modelID); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		cleanupCtx, cleanupCancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cleanupCancel()
		for _, step := range []string{
			"delete from upstream_models where upstream_id='" + upstreamID + "'",
			"delete from upstreams where id='" + upstreamID + "'",
			"delete from core_instances where id in ('" + v1Instance + "','" + v2Instance + "','" + v4Instance + "')",
			"delete from core_versions where id in ('" + v1Version + "','" + v2Version + "','" + v4Version + "')",
			"delete from models where model_id='" + modelID + "'",
			"delete from model_price_ledger_bindings where model_id='" + modelID + "'",
			// The model points at this revision; it can only go once the model is gone.
		} {
			if _, execErr := s.Pool.Exec(cleanupCtx, step); execErr != nil {
				t.Logf("cleanup %q: %v", step, execErr)
			}
		}
	})

	snapshots := &Snapshots{DB: s.Pool, Master: make([]byte, 32), Token: "token", BaseURL: "http://api:8080"}
	// override=false keeps admission in the loop: the older body must be accepted
	// by the same gate the deployment uses, not bypass it.
	older, err := snapshots.Build(ctx, v1Instance, false)
	if err != nil {
		t.Fatalf("build for the schema 1 core: %v", err)
	}
	newer, err := snapshots.Build(ctx, v2Instance, false)
	if err != nil {
		t.Fatalf("build for the schema 3 core: %v", err)
	}
	if older.Schema != 1 || newer.Schema != 3 {
		t.Fatalf("shapes = %d and %d", older.Schema, newer.Schema)
	}

	var v1Body, v2Body struct {
		Schema int              `json:"config_schema_version"`
		Models []map[string]any `json:"models"`
		Caps   []map[string]any `json:"upstream_models"`
	}
	if err = json.Unmarshal(older.Body, &v1Body); err != nil {
		t.Fatal(err)
	}
	if err = json.Unmarshal(newer.Body, &v2Body); err != nil {
		t.Fatal(err)
	}
	if v1Body.Schema != 1 || v2Body.Schema != 3 {
		t.Fatalf("declared schemas = %d and %d", v1Body.Schema, v2Body.Schema)
	}
	// The older body must speak the older field names and omit the newer ones.
	for _, cap := range v1Body.Caps {
		if _, present := cap["upstream_model_id"]; present {
			t.Fatalf("schema 1 body leaked upstream_model_id: %+v", cap)
		}
	}
	if err = ValidateSnapshot(older.Body); err != nil {
		t.Fatalf("schema 1 body rejected by its own validator: %v", err)
	}
	if err = ValidateSnapshot(newer.Body); err != nil {
		t.Fatalf("schema 3 body rejected: %v", err)
	}
	sealed, nonce, err := auth.Encrypt(make([]byte, 32), "sk-mix")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = s.Pool.Exec(ctx, `insert into upstreams(id,name,base_url,api_key_ciphertext,api_key_nonce,api_key_hint)
values($1,$2,'https://mix.example.test',$3,$4,'hint')`, upstreamID, "mix-up-"+suffix, sealed, nonce); err != nil {
		t.Fatal(err)
	}
	if _, err = s.Pool.Exec(ctx, `insert into upstream_models(upstream_id,upstream_model_id,model_id,tier)
values($1,'mix-provider',$2,'primary')`, upstreamID, modelID); err != nil {
		t.Fatal(err)
	}
	fourth, err := snapshots.Build(ctx, v4Instance, false)
	if err != nil {
		t.Fatalf("build for the schema 4 core: %v", err)
	}
	if fourth.Schema != 4 {
		t.Fatalf("schema 4 shape = %d", fourth.Schema)
	}
	var v4Body struct {
		Schema int              `json:"config_schema_version"`
		Caps   []map[string]any `json:"upstream_models"`
	}
	if err = json.Unmarshal(fourth.Body, &v4Body); err != nil {
		t.Fatal(err)
	}
	if v4Body.Schema != 4 {
		t.Fatalf("schema 4 shape = %d", v4Body.Schema)
	}
	found := false
	for _, capability := range v4Body.Caps {
		if capability["upstream_id"] != upstreamID || capability["model_id"] != modelID {
			continue
		}
		found = true
		if capability["tier"] != "primary" || capability["enabled"] != true {
			t.Fatalf("schema 4 binding = %+v", capability)
		}
	}
	if !found {
		t.Fatalf("schema 4 binding for %s/%s missing: %+v", upstreamID, modelID, v4Body.Caps)
	}
	if err = ValidateSnapshot(fourth.Body); err != nil {
		t.Fatalf("schema 4 body rejected: %v", err)
	}
}
