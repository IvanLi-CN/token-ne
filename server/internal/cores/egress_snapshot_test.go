package cores

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/IvanLi-CN/token-ne/server/internal/auth"
	"github.com/IvanLi-CN/token-ne/server/internal/xray"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

const (
	egressProfileID   = "0193f0c2-7b1a-7c3e-9f00-0000000000e1"
	egressUpstreamID  = "0193f0c2-7b1a-7c3e-9f00-0000000000e2"
	egressOtherID     = "0193f0c2-7b1a-7c3e-9f00-0000000000e3"
	egressInboundPort = 15001
)

// egressRows describes the fake database world for one bound upstream. A nil
// proxy binds nothing; proxyState is the stored runtime_state with enabled.
type egressWorld struct {
	proxyID     string
	proxyState  string
	enabled     bool
	inbound     int
	inboundNull bool
	bound       bool
	retired     bool
	missing     bool
}

// egressDB serves both the routing/policy queries and the egress projection.
func egressDB(world egressWorld, declared []string) *fakeDB {
	db := routingSnapshotDB(nil, nil, declared, true)
	base := db.row
	db.row = func(q string, args []any) fakeRow {
		switch {
		case strings.Contains(q, "from egress_proxies"):
			return fakeRow{err: pgx.ErrNoRows}
		case strings.Contains(q, "jsonb_agg"):
			keys, models, entries, capabilities := egressSnapshotRows(world)
			return fakeRow{values: []any{keys, models, entries, capabilities}}
		}
		return base(q, args)
	}
	baseRows := db.rows
	db.rows = func(q string, args []any) [][]any {
		if strings.Contains(q, "from egress_proxies") {
			if world.missing {
				return nil
			}
			if strings.Contains(q, "retired_at is not null") {
				if world.retired {
					return [][]any{{world.proxyID}}
				}
				return nil
			}
			if world.retired {
				return nil
			}
			var port any = world.inbound
			if world.inboundNull {
				port = nil
			}
			return [][]any{{world.proxyID, world.enabled, world.proxyState, port}}
		}
		return baseRows(q, args)
	}
	return db
}

func TestEgressSnapshotRejectsBoundProfileWithoutPort(t *testing.T) {
	db := egressDB(egressWorld{proxyID: egressProfileID, proxyState: "ready", enabled: true, inboundNull: true, bound: true}, []string{"egress_proxy"})
	s := Snapshots{DB: db, Master: make([]byte, 32), Token: "token", BaseURL: "http://api:8080"}
	if _, err := s.Build(context.Background(), uuid.NewString(), false); err == nil || !strings.Contains(err.Error(), "has no inbound port") {
		t.Fatalf("bound profile without port built a snapshot: %v", err)
	}
}

// A retired profile releases its port and leaves the Xray desired state, so a
// snapshot cannot carry its endpoint. The bound upstream must fail closed: it
// is removed with its relations instead of falling back to direct egress.
func TestSnapshotEgressDropsUpstreamBoundToRetiredProfile(t *testing.T) {
	db := egressDB(egressWorld{proxyID: egressProfileID, proxyState: "disabled", inboundNull: true, bound: true, retired: true}, []string{"egress_proxy"})
	snapshot := buildEgressSnapshot(t, db)
	body := egressBody(t, snapshot.Body)
	if len(body.Upstreams) != 0 || len(body.Proxies) != 0 || len(body.Capabilities) != 0 {
		t.Fatalf("retired-bound upstream survived: %+v", body)
	}
	if body.Features["egress_proxy"] {
		t.Fatal("retired-bound snapshot still declares egress_proxy")
	}
}

// A bound profile row that disappears must fail closed instead of publishing a
// dangling egress binding.
func TestSnapshotEgressRejectsMissingBoundProfile(t *testing.T) {
	db := egressDB(egressWorld{proxyID: egressProfileID, bound: true, missing: true}, egressDeclared)
	s := Snapshots{DB: db, Master: make([]byte, 32), Token: "token", BaseURL: "http://api:8080"}
	if _, err := s.Build(context.Background(), uuid.NewString(), false); err == nil || !strings.Contains(err.Error(), "bound egress profile") {
		t.Fatalf("missing bound profile built a snapshot: %v", err)
	}
}

// A retired sibling must not remove the live binding's endpoint or relations.
// This is also the restored-upstream case: the upstream is present in the
// candidate body and its retired profile must fail closed without poisoning
// the other live binding.
func TestEgressSectionKeepsLiveSiblingWhenProfileRetired(t *testing.T) {
	retiredProxy, liveProxy := "0193f0c2-7b1a-7c3e-9f00-0000000000f1", "0193f0c2-7b1a-7c3e-9f00-0000000000f2"
	retiredUpstream, liveUpstream := "0193f0c2-7b1a-7c3e-9f00-0000000000f3", "0193f0c2-7b1a-7c3e-9f00-0000000000f4"
	db := &fakeDB{}
	db.row = func(q string, _ []any) fakeRow {
		if strings.Contains(q, "control_status->'features'") {
			return fakeRow{values: []any{json.RawMessage(`["egress_proxy"]`)}}
		}
		return fakeRow{err: pgx.ErrNoRows}
	}
	db.rows = func(q string, _ []any) [][]any {
		switch {
		case strings.Contains(q, "retired_at is not null"):
			return [][]any{{retiredProxy}}
		case strings.Contains(q, "from egress_proxies"):
			return [][]any{{liveProxy, true, "ready", 15002}}
		default:
			return nil
		}
	}
	c := &configBody{
		Features: map[string]bool{},
		Upstreams: []boundUpstream{
			{upstream: upstream{ID: retiredUpstream}, EgressProxyID: &retiredProxy},
			{upstream: upstream{ID: liveUpstream}, EgressProxyID: &liveProxy},
		},
		Capabilities: json.RawMessage(`[{"upstream_id":"` + retiredUpstream + `"},{"upstream_id":"` + liveUpstream + `"}]`),
		ModelRoutes: []routeRule{
			{ID: "r1", UpstreamID: &retiredUpstream},
			{ID: "r2", UpstreamID: &liveUpstream},
		},
		UpstreamPolicies: []upstreamPolicy{
			{UpstreamID: retiredUpstream},
			{UpstreamID: liveUpstream},
		},
	}
	changed, err := (&Snapshots{}).egressSection(context.Background(), &fakeTx{db: db}, "instance", c)
	if err != nil || !changed {
		t.Fatalf("egressSection = %v %v", changed, err)
	}
	if len(c.Upstreams) != 1 || c.Upstreams[0].ID != liveUpstream || len(c.EgressProxies) != 1 || c.EgressProxies[0].ID != liveProxy {
		t.Fatalf("partial retirement projection = %+v / %+v", c.Upstreams, c.EgressProxies)
	}
	if !strings.Contains(string(c.Capabilities), liveUpstream) || strings.Contains(string(c.Capabilities), retiredUpstream) {
		t.Fatalf("capabilities after partial retirement = %s", c.Capabilities)
	}
	if len(c.ModelRoutes) != 1 || c.ModelRoutes[0].ID != "r2" || len(c.UpstreamPolicies) != 1 || c.UpstreamPolicies[0].UpstreamID != liveUpstream {
		t.Fatalf("relations after partial retirement = %+v / %+v", c.ModelRoutes, c.UpstreamPolicies)
	}
}

func egressSnapshotRows(world egressWorld) (keys, models, entries, capabilities json.RawMessage) {
	ciphertext, nonce, err := auth.Encrypt(make([]byte, 32), "sk-mock")
	if err != nil {
		panic(err)
	}
	keys = json.RawMessage(`[]`)
	models = json.RawMessage(`[{"model_id":"gpt-4o","enabled":true,"kind":"chat","shutdown_date":null,"created_at":1764806400,"billing":{"input_usd_per_mtok":1,"cached_input_usd_per_mtok":null,"output_usd_per_mtok":2}}]`)
	binding := "[]"
	if world.bound {
		binding = `["` + world.proxyID + `"]`
	}
	// 选择策略列是 not-null default 'sticky'：每一行都带着它，无论是否绑定。
	selection := `,"egress_selection":"sticky"`
	entries = []byte(`[{"id":"` + egressUpstreamID + `","name":"mock","base_url":"https://mock.example.com","auth_style":"bearer","enabled":true,"connect_timeout_ms":10000,"first_byte_timeout_ms":90000,"idle_timeout_ms":300000,"egress_proxy_ids":` + binding + selection + `,"cipher":"` +
		base64.StdEncoding.EncodeToString(ciphertext) + `","nonce":"` + base64.StdEncoding.EncodeToString(nonce) + `"}]`)
	capabilities = json.RawMessage(`[{"upstream_id":"` + egressUpstreamID + `","upstream_model_id":"upstream-gpt-4o","model_id":"gpt-4o","enabled":true}]`)
	return keys, models, entries, capabilities
}

func buildEgressSnapshot(t *testing.T, db *fakeDB) Snapshot {
	t.Helper()
	s := Snapshots{DB: db, Master: make([]byte, 32), Token: "token", BaseURL: "http://api:8080"}
	snapshot, err := s.Build(context.Background(), uuid.NewString(), false)
	if err != nil {
		t.Fatal(err)
	}
	return snapshot
}

func egressBody(t *testing.T, body []byte) struct {
	Features map[string]bool `json:"features"`
	Proxies  []struct {
		ID       string `json:"id"`
		Endpoint string `json:"endpoint"`
		Enabled  bool   `json:"enabled"`
	} `json:"egress_proxies"`
	Upstreams []struct {
		ID              string   `json:"id"`
		EgressProxyID   *string  `json:"egress_proxy_id"`
		EgressProxyIDs  []string `json:"egress_proxy_ids"`
		EgressSelection string   `json:"egress_selection"`
	} `json:"upstreams"`
	Capabilities []struct {
		UpstreamID string `json:"upstream_id"`
	} `json:"upstream_models"`
	Policies []json.RawMessage `json:"upstream_policies"`
	Routes   []json.RawMessage `json:"model_routes"`
} {
	t.Helper()
	var parsed struct {
		Features map[string]bool `json:"features"`
		Proxies  []struct {
			ID       string `json:"id"`
			Endpoint string `json:"endpoint"`
			Enabled  bool   `json:"enabled"`
		} `json:"egress_proxies"`
		Upstreams []struct {
			ID              string   `json:"id"`
			EgressProxyID   *string  `json:"egress_proxy_id"`
			EgressProxyIDs  []string `json:"egress_proxy_ids"`
			EgressSelection string   `json:"egress_selection"`
		} `json:"upstreams"`
		Capabilities []struct {
			UpstreamID string `json:"upstream_id"`
		} `json:"upstream_models"`
		Policies []json.RawMessage `json:"upstream_policies"`
		Routes   []json.RawMessage `json:"model_routes"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil {
		t.Fatal(err)
	}
	return parsed
}

var egressDeclared = append(append([]string{}, coreFeaturesOnly...), FeatureEgressProxy)

// A declaring core receives the profile next to the bound upstream, and the
// snapshot stays schema-valid.
func TestSnapshotEgressForDeclaringCore(t *testing.T) {
	world := egressWorld{proxyID: egressProfileID, proxyState: "ready", enabled: true, inbound: egressInboundPort, bound: true}
	snapshot := buildEgressSnapshot(t, egressDB(world, egressDeclared))
	body := egressBody(t, snapshot.Body)

	if !body.Features[FeatureEgressProxy] {
		t.Fatal("egress_proxy feature missing")
	}
	if len(body.Proxies) != 1 || body.Proxies[0].ID != egressProfileID || !body.Proxies[0].Enabled {
		t.Fatalf("proxy projection = %+v", body.Proxies)
	}
	want := "socks5h://xray:15001"
	if body.Proxies[0].Endpoint != want {
		t.Fatalf("endpoint = %q, want %q", body.Proxies[0].Endpoint, want)
	}
	if len(body.Upstreams) != 1 || body.Upstreams[0].EgressProxyID == nil || *body.Upstreams[0].EgressProxyID != egressProfileID {
		t.Fatalf("upstream binding = %+v", body.Upstreams)
	}
	if len(body.Capabilities) != 1 {
		t.Fatalf("capability relation dropped: %+v", body.Capabilities)
	}
	// Neither the third-party protocol, the server address nor a credential may
	// appear anywhere in the snapshot.
	text := string(snapshot.Body)
	for _, forbidden := range []string{"proxy.example.test", "socks5://", `"protocol":"vmess"`, `"credentials"`} {
		if strings.Contains(text, forbidden) {
			t.Fatalf("snapshot leaked %q: %s", forbidden, text)
		}
	}
	validateSnapshotSchema(t, snapshot.Body)
	if !snapshot.ProxyBound {
		t.Fatal("snapshot did not report the proxy binding")
	}
}

// A non-declaring core must never receive the field: the upstream and its
// capability relations are removed, and no proxy entry survives.
func TestSnapshotEgressOmittedForNonDeclaringCore(t *testing.T) {
	world := egressWorld{proxyID: egressProfileID, proxyState: "ready", enabled: true, inbound: egressInboundPort, bound: true}
	snapshot := buildEgressSnapshot(t, egressDB(world, coreFeaturesOnly))
	body := egressBody(t, snapshot.Body)

	if _, ok := body.Features[FeatureEgressProxy]; ok {
		t.Fatal("non-declaring core received the egress_proxy feature")
	}
	if !strings.Contains(string(snapshot.Body), `"egress_proxies"`) {
		// An absent array is the phase-one shape; an empty one is also allowed but
		// the byte-compatibility rule prefers absent.
	} else {
		t.Fatal("non-declaring core received egress_proxies")
	}
	if strings.Contains(string(snapshot.Body), `"egress_proxy_id":`) || strings.Contains(string(snapshot.Body), `"egress_proxy_ids":`) {
		t.Fatalf("non-declaring core received a binding: %s", snapshot.Body)
	}
	if strings.Contains(string(snapshot.Body), `"egress_selection"`) {
		t.Fatalf("non-declaring core received a selection policy: %s", snapshot.Body)
	}
	if len(body.Upstreams) != 0 || len(body.Capabilities) != 0 {
		t.Fatalf("bound upstream survived: upstreams=%+v capabilities=%+v", body.Upstreams, body.Capabilities)
	}
	if !snapshot.ProxyBound {
		t.Fatal("snapshot must still report the deployment binding for the weight gate")
	}
	validateSnapshotSchema(t, snapshot.Body)
}

// A profile that is bound but not effectively enabled stays listed with
// enabled=false, so the reference never dangles.
func TestSnapshotEgressDisabledProfileStaysListed(t *testing.T) {
	for _, tc := range []struct {
		state   string
		enabled bool
	}{
		{"degraded", true},
		{"pending", true},
		{"ready", false},
		{"disabled", false},
	} {
		t.Run(tc.state, func(t *testing.T) {
			world := egressWorld{proxyID: egressProfileID, proxyState: tc.state, enabled: tc.enabled, inbound: egressInboundPort, bound: true}
			body := egressBody(t, buildEgressSnapshot(t, egressDB(world, egressDeclared)).Body)
			if len(body.Proxies) != 1 || body.Proxies[0].Enabled {
				t.Fatalf("%s/%v projected as %+v", tc.state, tc.enabled, body.Proxies)
			}
		})
	}
	// swapping keeps the route live, so it stays enabled.
	world := egressWorld{proxyID: egressProfileID, proxyState: "swapping", enabled: true, inbound: egressInboundPort, bound: true}
	body := egressBody(t, buildEgressSnapshot(t, egressDB(world, egressDeclared)).Body)
	if len(body.Proxies) != 1 || !body.Proxies[0].Enabled {
		t.Fatal("swapping profile lost its eligibility")
	}
}

// A profile no upstream binds is omitted even when it exists in the database.
func TestSnapshotEgressOmitsUnboundProfile(t *testing.T) {
	world := egressWorld{proxyID: egressProfileID, proxyState: "ready", enabled: true, inbound: egressInboundPort, bound: false}
	snapshot := buildEgressSnapshot(t, egressDB(world, egressDeclared))
	if strings.Contains(string(snapshot.Body), "egress_proxies") {
		t.Fatalf("unbound profile was published: %s", snapshot.Body)
	}
	if snapshot.ProxyBound {
		t.Fatal("unbound deployment reported as bound")
	}
}

// A pool-capable core receives the member set and the policy; the legacy single
// value is not published next to it.
func TestSnapshotEgressPoolShapeForPoolCore(t *testing.T) {
	first, second := egressProfileID, egressOtherID
	c := &configBody{
		Features:     map[string]bool{},
		Upstreams:    []boundUpstream{{upstream: upstream{ID: egressUpstreamID}, EgressProxyIDs: []string{first, second}, EgressSelection: "lru"}},
		Capabilities: json.RawMessage(`[{"upstream_id":"` + egressUpstreamID + `"}]`),
	}
	db := &fakeDB{}
	db.row = func(q string, _ []any) fakeRow {
		if strings.Contains(q, "control_status->'features'") {
			return fakeRow{values: []any{json.RawMessage(`["egress_proxy","egress_proxy_pool"]`)}}
		}
		return fakeRow{err: pgx.ErrNoRows}
	}
	db.rows = func(q string, _ []any) [][]any {
		switch {
		case strings.Contains(q, "retired_at is not null"):
			return nil
		case strings.Contains(q, "from egress_proxies"):
			return [][]any{{first, true, "ready", 15001}, {second, true, "ready", 15002}}
		}
		return nil
	}
	if _, err := (&Snapshots{}).egressSection(context.Background(), &fakeTx{db: db}, "instance", c); err != nil {
		t.Fatal(err)
	}
	if len(c.Upstreams) != 1 || len(c.Upstreams[0].EgressProxyIDs) != 2 || c.Upstreams[0].EgressProxyID != nil || c.Upstreams[0].EgressSelection != "lru" {
		t.Fatalf("pool shape = %+v", c.Upstreams)
	}
	if len(c.EgressProxies) != 2 || !c.Features[FeatureEgressProxy] || !c.Features[FeatureEgressProxyPool] {
		t.Fatalf("pool projection = %+v features=%+v", c.EgressProxies, c.Features)
	}
}

// A core that declares the pool capability receives the whole multi-member
// pool; the single-value downgrade only applies to cores without it.
func TestSnapshotBuildPublishesMultiMemberPoolForPoolCore(t *testing.T) {
	first, second := egressProfileID, egressOtherID
	declared := append(append([]string{}, coreFeaturesOnly...), FeatureEgressProxy, FeatureEgressProxyPool)
	db := routingSnapshotDB(nil, nil, declared, true)
	baseRow, baseRows := db.row, db.rows
	db.row = func(q string, args []any) fakeRow {
		switch {
		case strings.Contains(q, "from egress_proxies"):
			return fakeRow{err: pgx.ErrNoRows}
		case strings.Contains(q, "jsonb_agg"):
			keys, models, entries, capabilities := egressSnapshotRows(egressWorld{proxyID: first, bound: true})
			entries = json.RawMessage(strings.Replace(
				strings.Replace(string(entries), `["`+first+`"]`, `["`+first+`","`+second+`"]`, 1),
				`"sticky"`, `"lru"`, 1))
			return fakeRow{values: []any{keys, models, entries, capabilities}}
		}
		return baseRow(q, args)
	}
	db.rows = func(q string, args []any) [][]any {
		switch {
		case strings.Contains(q, "retired_at is not null"):
			return nil
		case strings.Contains(q, "from egress_proxies"):
			return [][]any{{first, true, "ready", 15001}, {second, true, "ready", 15002}}
		}
		return baseRows(q, args)
	}
	snapshot := buildEgressSnapshot(t, db)
	if err := ValidateSnapshot(snapshot.Body); err != nil {
		t.Fatalf("published pool snapshot rejected: %v", err)
	}
	if err := RequireSnapshotFeatures(declared, snapshot.Body); err != nil {
		t.Fatalf("pool snapshot violates declared features: %v", err)
	}
	body := egressBody(t, snapshot.Body)
	if len(body.Upstreams) != 1 {
		t.Fatalf("upstreams = %+v", body.Upstreams)
	}
	u := body.Upstreams[0]
	if len(u.EgressProxyIDs) != 2 || u.EgressProxyIDs[0] != first || u.EgressProxyIDs[1] != second || u.EgressSelection != "lru" || u.EgressProxyID != nil {
		t.Fatalf("wire pool shape = %+v", u)
	}
	if len(body.Proxies) != 2 || !body.Features[FeatureEgressProxy] || !body.Features[FeatureEgressProxyPool] {
		t.Fatalf("wire proxies/features = %+v / %+v", body.Proxies, body.Features)
	}
}

// A core without the pool capability must lose a multi-member pool entirely:
// publishing one member, or direct egress, would change the administrator's
// routing.
func TestSnapshotEgressDropsMultiMemberPoolForNonPoolCore(t *testing.T) {
	first, second := egressProfileID, egressOtherID
	c := &configBody{
		Features:     map[string]bool{},
		Upstreams:    []boundUpstream{{upstream: upstream{ID: egressUpstreamID}, EgressProxyIDs: []string{first, second}, EgressSelection: "lru"}},
		Capabilities: json.RawMessage(`[{"upstream_id":"` + egressUpstreamID + `"}]`),
	}
	db := &fakeDB{}
	db.row = func(q string, _ []any) fakeRow {
		if strings.Contains(q, "control_status->'features'") {
			return fakeRow{values: []any{json.RawMessage(`["egress_proxy"]`)}}
		}
		return fakeRow{err: pgx.ErrNoRows}
	}
	db.rows = func(q string, _ []any) [][]any {
		if strings.Contains(q, "retired_at is not null") {
			return nil
		}
		return nil
	}
	changed, err := (&Snapshots{}).egressSection(context.Background(), &fakeTx{db: db}, "instance", c)
	if err != nil || !changed {
		t.Fatalf("egressSection = %v %v", changed, err)
	}
	if len(c.Upstreams) != 0 || len(c.EgressProxies) != 0 {
		t.Fatalf("multi-member pool survived: %+v / %+v", c.Upstreams, c.EgressProxies)
	}
	if c.Features[FeatureEgressProxy] || c.Features[FeatureEgressProxyPool] {
		t.Fatalf("dropped pool still declared features: %+v", c.Features)
	}
}

// A deployment with no egress row at all keeps the phase-one bytes exactly.
func TestSnapshotWithoutEgressKeepsPhaseOneBytes(t *testing.T) {
	world := egressWorld{proxyID: egressProfileID, proxyState: "ready", enabled: true, inbound: egressInboundPort, bound: false}
	db := egressDB(world, coreFeaturesOnly)
	db.rows = func(q string, _ []any) [][]any { return nil }
	body := buildEgressSnapshot(t, db).Body
	for _, absent := range []string{"egress_proxies", `"egress_proxy_id":`, `"egress_proxy_ids":`, "egress_selection", `"egress_proxy"`, `"egress_proxy_pool"`} {
		if strings.Contains(string(body), absent) {
			t.Fatalf("phase-one snapshot gained %q: %s", absent, body)
		}
	}
	// The upstream list must be exactly the previous shape: no null binding.
	var parsed struct {
		Upstreams []map[string]json.RawMessage `json:"upstreams"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil {
		t.Fatal(err)
	}
	for _, u := range parsed.Upstreams {
		if _, ok := u["egress_proxy_ids"]; ok {
			t.Fatalf("phase-one upstream carries the binding key: %+v", u)
		}
	}
}

// egressValidationBody builds a minimal but otherwise valid snapshot carrying
// the given proxies and bindings.
func egressValidationBody(features string, proxies string, upstreams string) []byte {
	return []byte(`{
		"features": ` + features + `,
		"models": [{"model_id":"gpt-5"}],
		"upstreams": ` + upstreams + `,
		"egress_proxies": ` + proxies + `,
		"model_routes": [],
		"upstream_policies": []
	}`)
}

func TestValidateSnapshotEgressRejections(t *testing.T) {
	const (
		proxyA = `{"id":"0193f0c2-7b1a-7c3e-9f00-0000000000e1","endpoint":"socks5h://xray:15001","enabled":true}`
		upA    = `{"id":"0193f0c2-7b1a-7c3e-9f00-0000000000e2","name":"mock","base_url":"https://mock.example.com","auth_style":"bearer","api_key":"sk","enabled":true,"egress_proxy_id":"0193f0c2-7b1a-7c3e-9f00-0000000000e1"}`
		upNoB  = `{"id":"0193f0c2-7b1a-7c3e-9f00-0000000000e2","name":"mock","base_url":"https://mock.example.com","auth_style":"bearer","api_key":"sk","enabled":true}`
		upPool = `{"id":"0193f0c2-7b1a-7c3e-9f00-0000000000e2","name":"mock","base_url":"https://mock.example.com","auth_style":"bearer","api_key":"sk","enabled":true,"egress_proxy_ids":["0193f0c2-7b1a-7c3e-9f00-0000000000e1"],"egress_selection":"lru"}`
	)
	on := `{"egress_proxy":true}`
	poolOn := `{"egress_proxy":true,"egress_proxy_pool":true}`
	off := `{"egress_proxy":false}`
	absent := `{}`

	valid := egressValidationBody(on, `[`+proxyA+`]`, `[`+upA+`]`)
	if err := ValidateSnapshot(valid); err != nil {
		t.Fatalf("valid egress snapshot rejected: %v", err)
	}
	if err := ValidateSnapshot(egressValidationBody(poolOn, `[`+proxyA+`]`, `[`+upPool+`]`)); err != nil {
		t.Fatalf("valid pool snapshot rejected: %v", err)
	}

	for _, tc := range []struct {
		name string
		body []byte
		path string
	}{
		{"bad endpoint scheme", egressValidationBody(on, `[{"id":"0193f0c2-7b1a-7c3e-9f00-0000000000e1","endpoint":"socks5://xray:15001","enabled":true}]`, `[`+upA+`]`), "egress_proxies[0].endpoint"},
		{"uppercase scheme", egressValidationBody(on, `[{"id":"0193f0c2-7b1a-7c3e-9f00-0000000000e1","endpoint":"SOCKS5H://xray:15001","enabled":true}]`, `[`+upA+`]`), "egress_proxies[0].endpoint"},
		{"leading zero port", egressValidationBody(on, `[{"id":"0193f0c2-7b1a-7c3e-9f00-0000000000e1","endpoint":"socks5h://xray:015001","enabled":true}]`, `[`+upA+`]`), "egress_proxies[0].endpoint"},
		{"low port", egressValidationBody(on, `[{"id":"0193f0c2-7b1a-7c3e-9f00-0000000000e1","endpoint":"socks5h://xray:1023","enabled":true}]`, `[`+upA+`]`), "egress_proxies[0].endpoint"},
		{"high port", egressValidationBody(on, `[{"id":"0193f0c2-7b1a-7c3e-9f00-0000000000e1","endpoint":"socks5h://xray:65536","enabled":true}]`, `[`+upA+`]`), "egress_proxies[0].endpoint"},
		{"credentials in endpoint", egressValidationBody(on, `[{"id":"0193f0c2-7b1a-7c3e-9f00-0000000000e1","endpoint":"socks5h://user:pass@xray:15001","enabled":true}]`, `[`+upA+`]`), "egress_proxies[0].endpoint"},
		{"path in endpoint", egressValidationBody(on, `[{"id":"0193f0c2-7b1a-7c3e-9f00-0000000000e1","endpoint":"socks5h://xray:15001/socks","enabled":true}]`, `[`+upA+`]`), "egress_proxies[0].endpoint"},
		{"bare ipv6 host", egressValidationBody(on, `[{"id":"0193f0c2-7b1a-7c3e-9f00-0000000000e1","endpoint":"socks5h://::1:15001","enabled":true}]`, `[`+upA+`]`), "egress_proxies[0].endpoint"},
		{"non canonical id", egressValidationBody(on, `[{"id":"0193F0C2-7B1A-7C3E-9F00-0000000000E1","endpoint":"socks5h://xray:15001","enabled":true}]`, `[`+upA+`]`), "egress_proxies[0].id"},
		{"duplicate id", egressValidationBody(on, `[`+proxyA+`,`+proxyA+`]`, `[`+upA+`]`), "egress_proxies.id"},
		{"unknown proxy field", egressValidationBody(on, `[{"id":"0193f0c2-7b1a-7c3e-9f00-0000000000e1","endpoint":"socks5h://xray:15001","enabled":true,"protocol":"vmess"}]`, `[`+upA+`]`), "egress_proxies[0].protocol"},
		{"dangling binding", egressValidationBody(on, `[`+proxyA+`]`, `[{"id":"0193f0c2-7b1a-7c3e-9f00-0000000000e2","name":"mock","base_url":"https://mock.example.com","auth_style":"bearer","api_key":"sk","enabled":true,"egress_proxy_id":"0193f0c2-7b1a-7c3e-9f00-0000000000e9"}]`), "upstreams[0].egress_proxy_id"},
		{"feature false", egressValidationBody(off, `[`+proxyA+`]`, `[`+upA+`]`), "egress_proxies"},
		{"feature absent", egressValidationBody(absent, `[`+proxyA+`]`, `[`+upA+`]`), "egress_proxies"},
		{"binding without feature", egressValidationBody(absent, `[]`, `[`+upA+`]`), "upstreams[0].egress_proxy_id"},
		{"binding feature false", egressValidationBody(off, `[]`, `[`+upA+`]`), "upstreams[0].egress_proxy_id"},
		{"pool without pool feature", egressValidationBody(on, `[`+proxyA+`]`, `[`+upPool+`]`), "upstreams[0].egress_proxy_ids"},
		{"selection without pool feature", egressValidationBody(on, `[`+proxyA+`]`, `[{"id":"0193f0c2-7b1a-7c3e-9f00-0000000000e2","name":"mock","base_url":"https://mock.example.com","auth_style":"bearer","api_key":"sk","enabled":true,"egress_selection":"lru"}]`), "upstreams[0].egress_selection"},
		{"selection on empty pool", egressValidationBody(poolOn, `[`+proxyA+`]`, `[{"id":"0193f0c2-7b1a-7c3e-9f00-0000000000e2","name":"mock","base_url":"https://mock.example.com","auth_style":"bearer","api_key":"sk","enabled":true,"egress_proxy_ids":[],"egress_selection":"lru"}]`), "upstreams[0].egress_selection"},
		{"both binding shapes", egressValidationBody(poolOn, `[`+proxyA+`]`, `[{"id":"0193f0c2-7b1a-7c3e-9f00-0000000000e2","name":"mock","base_url":"https://mock.example.com","auth_style":"bearer","api_key":"sk","enabled":true,"egress_proxy_id":"0193f0c2-7b1a-7c3e-9f00-0000000000e1","egress_proxy_ids":["0193f0c2-7b1a-7c3e-9f00-0000000000e1"]}]`), "upstreams[0]"},
		{"duplicate pool member", egressValidationBody(poolOn, `[`+proxyA+`]`, `[{"id":"0193f0c2-7b1a-7c3e-9f00-0000000000e2","name":"mock","base_url":"https://mock.example.com","auth_style":"bearer","api_key":"sk","enabled":true,"egress_proxy_ids":["0193f0c2-7b1a-7c3e-9f00-0000000000e1","0193f0c2-7b1a-7c3e-9f00-0000000000e1"]}]`), "upstreams[0].egress_proxy_ids"},
		{"dangling pool member", egressValidationBody(poolOn, `[`+proxyA+`]`, `[{"id":"0193f0c2-7b1a-7c3e-9f00-0000000000e2","name":"mock","base_url":"https://mock.example.com","auth_style":"bearer","api_key":"sk","enabled":true,"egress_proxy_ids":["0193f0c2-7b1a-7c3e-9f00-0000000000e9"]}]`), "upstreams[0].egress_proxy_ids"},
		{"uppercase pool member", egressValidationBody(poolOn, `[`+proxyA+`]`, `[{"id":"0193f0c2-7b1a-7c3e-9f00-0000000000e2","name":"mock","base_url":"https://mock.example.com","auth_style":"bearer","api_key":"sk","enabled":true,"egress_proxy_ids":["0193F0C2-7B1A-7C3E-9F00-0000000000E1"]}]`), "upstreams[0].egress_proxy_ids"},
		{"unknown selection", egressValidationBody(poolOn, `[`+proxyA+`]`, `[{"id":"0193f0c2-7b1a-7c3e-9f00-0000000000e2","name":"mock","base_url":"https://mock.example.com","auth_style":"bearer","api_key":"sk","enabled":true,"egress_proxy_ids":["0193f0c2-7b1a-7c3e-9f00-0000000000e1"],"egress_selection":"weighted"}]`), "upstreams[0].egress_selection"},
		{"misspelled binding", egressValidationBody(on, `[]`, `[{"id":"0193f0c2-7b1a-7c3e-9f00-0000000000e2","name":"mock","base_url":"https://mock.example.com","auth_style":"bearer","api_key":"sk","enabled":true,"egressProxyId":"0193f0c2-7b1a-7c3e-9f00-0000000000e1"}]`), "upstreams[0].egressProxyId"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			err := ValidateSnapshot(tc.body)
			var rejection *SnapshotValidationError
			if !errors.As(err, &rejection) || len(rejection.Details) == 0 {
				t.Fatalf("accepted or misreported: %v", err)
			}
			if rejection.Details[0].Path != tc.path {
				t.Fatalf("path = %q, want %q", rejection.Details[0].Path, tc.path)
			}
		})
	}

	// An absent array with all-null bindings is the valid non-declaring shape.
	if err := ValidateSnapshot(egressValidationBody(absent, `[]`, `[`+upNoB+`]`)); err != nil {
		t.Fatalf("non-declaring shape rejected: %v", err)
	}
}

func TestSnapshotFeaturesRequiresEgressProxy(t *testing.T) {
	for _, tc := range []struct {
		name string
		body []byte
		want bool
	}{
		{"empty required nothing", []byte(`{"upstreams":[],"features":{}}`), false},
		{"binding requires the feature", []byte(`{"features":{},"upstreams":[{"id":"a","egress_proxy_id":"p"}]}`), true},
		{"null binding requires nothing", []byte(`{"features":{},"upstreams":[{"id":"a","egress_proxy_id":null}]}`), true},
		{"proxies require the feature", []byte(`{"features":{},"egress_proxies":[{"id":"p"}]}`), true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			required, err := SnapshotFeatures(tc.body)
			if err != nil {
				t.Fatal(err)
			}
			found := false
			for _, f := range required {
				if f == FeatureEgressProxy {
					found = true
				}
			}
			if tc.name == "null binding requires nothing" {
				if found {
					t.Fatal("a null binding must not require the capability")
				}
				return
			}
			if found != tc.want {
				t.Fatalf("required = %v", required)
			}
		})
	}
	// A non-declaring core is refused the moment the snapshot carries a binding.
	declared := append([]string{}, coreFeaturesOnly...)
	body := []byte(`{"features":{"egress_proxy":true},"upstreams":[{"id":"a","egress_proxy_id":"0193f0c2-7b1a-7c3e-9f00-0000000000e1"}],"egress_proxies":[{"id":"0193f0c2-7b1a-7c3e-9f00-0000000000e1","endpoint":"socks5h://xray:15001","enabled":true}]}`)
	if err := RequireSnapshotFeatures(declared, body); !errors.Is(err, ErrFeature) {
		t.Fatalf("non-declaring core accepted the snapshot: %v", err)
	}
}

// A core that does not declare egress_proxy_pool must never see egress_selection,
// not even for a direct upstream: the column is not-null with a sticky default,
// so every row carries one until this gate strips it.
func TestEgressSectionStripsSelectionForDirectUpstreams(t *testing.T) {
	pooled := egressProfileID
	direct := "0193f0c2-7b1a-7c3e-9f00-0000000000d1"
	c := &configBody{
		Features: map[string]bool{},
		Upstreams: []boundUpstream{
			{upstream: upstream{ID: egressUpstreamID}, EgressProxyIDs: []string{pooled}, EgressSelection: "lru"},
			{upstream: upstream{ID: direct}, EgressSelection: "sticky"},
		},
		Capabilities: json.RawMessage(`[{"upstream_id":"` + egressUpstreamID + `"},{"upstream_id":"` + direct + `"}]`),
	}
	db := &fakeDB{}
	db.row = func(q string, _ []any) fakeRow {
		if strings.Contains(q, "control_status->'features'") {
			return fakeRow{values: []any{json.RawMessage(`["egress_proxy"]`)}}
		}
		return fakeRow{err: pgx.ErrNoRows}
	}
	db.rows = func(q string, _ []any) [][]any {
		switch {
		case strings.Contains(q, "retired_at is not null"):
			return nil
		case strings.Contains(q, "from egress_proxies"):
			return [][]any{{pooled, true, "ready", 15001}}
		}
		return nil
	}
	changed, err := (&Snapshots{}).egressSection(context.Background(), &fakeTx{db: db}, "instance", c)
	if err != nil || !changed {
		t.Fatalf("egressSection = %v %v", changed, err)
	}
	if len(c.Upstreams) != 2 {
		t.Fatalf("upstreams = %+v", c.Upstreams)
	}
	// 单成员池对非池 core 降级为单值形状，且不携带策略。
	if c.Upstreams[0].EgressProxyID == nil || *c.Upstreams[0].EgressProxyID != pooled || c.Upstreams[0].EgressSelection != "" {
		t.Fatalf("single-member downgrade = %+v", c.Upstreams[0])
	}
	if c.Upstreams[1].EgressSelection != "" {
		t.Fatalf("direct upstream kept a selection: %+v", c.Upstreams[1])
	}
}

// Retiring one member of a pool drops only that member: the upstream keeps
// serving through the remaining members (REQ-EGP-005).
func TestEgressSectionFiltersRetiredMemberFromPool(t *testing.T) {
	retired, live := "0193f0c2-7b1a-7c3e-9f00-0000000000f1", "0193f0c2-7b1a-7c3e-9f00-0000000000f2"
	c := &configBody{
		Features: map[string]bool{},
		Upstreams: []boundUpstream{
			{upstream: upstream{ID: egressUpstreamID}, EgressProxyIDs: []string{retired, live}, EgressSelection: "lru"},
		},
		Capabilities: json.RawMessage(`[{"upstream_id":"` + egressUpstreamID + `"}]`),
	}
	db := &fakeDB{}
	db.row = func(q string, _ []any) fakeRow {
		if strings.Contains(q, "control_status->'features'") {
			return fakeRow{values: []any{json.RawMessage(`["egress_proxy","egress_proxy_pool"]`)}}
		}
		return fakeRow{err: pgx.ErrNoRows}
	}
	db.rows = func(q string, _ []any) [][]any {
		switch {
		case strings.Contains(q, "retired_at is not null"):
			return [][]any{{retired}}
		case strings.Contains(q, "from egress_proxies"):
			return [][]any{{live, true, "ready", 15002}}
		}
		return nil
	}
	changed, err := (&Snapshots{}).egressSection(context.Background(), &fakeTx{db: db}, "instance", c)
	if err != nil || !changed {
		t.Fatalf("egressSection = %v %v", changed, err)
	}
	if len(c.Upstreams) != 1 || len(c.Upstreams[0].EgressProxyIDs) != 1 || c.Upstreams[0].EgressProxyIDs[0] != live || c.Upstreams[0].EgressSelection != "lru" {
		t.Fatalf("pool after retirement = %+v", c.Upstreams)
	}
	if len(c.EgressProxies) != 1 || c.EgressProxies[0].ID != live {
		t.Fatalf("proxies after retirement = %+v", c.EgressProxies)
	}
	if !c.Features[FeatureEgressProxy] || !c.Features[FeatureEgressProxyPool] {
		t.Fatalf("features after retirement = %+v", c.Features)
	}
}

// When every member of a pool is retired the upstream fails closed instead of
// publishing an empty pool, which core would read as direct egress.
func TestEgressSectionDropsPoolWhoseMembersAllRetired(t *testing.T) {
	retired := "0193f0c2-7b1a-7c3e-9f00-0000000000f1"
	c := &configBody{
		Features:     map[string]bool{},
		Upstreams:    []boundUpstream{{upstream: upstream{ID: egressUpstreamID}, EgressProxyIDs: []string{retired}, EgressSelection: "sticky"}},
		Capabilities: json.RawMessage(`[{"upstream_id":"` + egressUpstreamID + `"}]`),
	}
	db := &fakeDB{}
	db.row = func(q string, _ []any) fakeRow {
		if strings.Contains(q, "control_status->'features'") {
			return fakeRow{values: []any{json.RawMessage(`["egress_proxy","egress_proxy_pool"]`)}}
		}
		return fakeRow{err: pgx.ErrNoRows}
	}
	db.rows = func(q string, _ []any) [][]any {
		if strings.Contains(q, "retired_at is not null") {
			return [][]any{{retired}}
		}
		return nil
	}
	changed, err := (&Snapshots{}).egressSection(context.Background(), &fakeTx{db: db}, "instance", c)
	// 与旧单值路径一致：没有任何代理绑定后，egress 段缺席且不再报告代理绑定。
	if err != nil || changed {
		t.Fatalf("egressSection = %v %v", changed, err)
	}
	if len(c.Upstreams) != 0 || strings.Contains(string(c.Capabilities), egressUpstreamID) {
		t.Fatalf("fully retired pool survived: upstreams=%+v capabilities=%s", c.Upstreams, c.Capabilities)
	}

}

// The pool shape and its selection policy both require egress_proxy_pool; an
// empty array is direct egress and requires nothing.
func TestSnapshotFeaturesRequiresEgressProxyPool(t *testing.T) {
	for _, tc := range []struct {
		name string
		body string
		want bool
	}{
		{"pool requires the capability", `{"features":{},"upstreams":[{"id":"a","egress_proxy_ids":["p"]}]}`, true},
		{"selection requires the capability", `{"features":{},"upstreams":[{"id":"a","egress_selection":"sticky"}]}`, true},
		{"empty pool requires nothing", `{"features":{},"upstreams":[{"id":"a","egress_proxy_ids":[]}]}`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			required, err := SnapshotFeatures([]byte(tc.body))
			if err != nil {
				t.Fatal(err)
			}
			found := false
			for _, f := range required {
				if f == FeatureEgressProxyPool {
					found = true
				}
			}
			if found != tc.want {
				t.Fatalf("required = %v", required)
			}
		})
	}
	// 未声明池能力的 core 收到带策略的快照被拒。
	declared := append(append([]string{}, coreFeaturesOnly...), FeatureEgressProxy)
	if err := RequireSnapshotFeatures(declared, []byte(`{"features":{},"upstreams":[{"id":"a","egress_selection":"sticky"}]}`)); !errors.Is(err, ErrFeature) {
		t.Fatalf("non-pool core accepted a selection: %v", err)
	}
}

// egressFakeReconciler records what the loop handed to Xray.
type egressFakeReconciler struct {
	summary xray.Summary
	targets []xray.Target
	calls   int
}

func (f *egressFakeReconciler) StartupReconcile(_ context.Context, targets []xray.Target) xray.Summary {
	f.calls++
	f.targets = targets
	return f.summary
}
