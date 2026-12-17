package store

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/auth"
	"github.com/IvanLi-CN/token-ne/server/internal/proxyimport"
	"github.com/google/uuid"
)

// egressFixture is one isolated slice of the egress tables: the profiles it
// created and the upstreams that bind them.
type egressFixture struct {
	store  *Store
	ctx    context.Context
	ids    []string
	ports  PortRange
	audit  Audit
	master []byte
}

func newEgressFixture(t *testing.T) *egressFixture {
	t.Helper()
	dsn := os.Getenv("TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("TEST_DATABASE_URL not set")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	t.Cleanup(cancel)
	s, e := Open(ctx, dsn)
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(s.Close)
	f := &egressFixture{store: s, ctx: ctx, ports: PortRange{Min: 16000, Max: 16002},
		audit: Audit{Actor: "tester", Action: "egress_proxy.test", Payload: json.RawMessage(`{}`)}, master: make([]byte, 32)}
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		for _, id := range f.ids {
			_, _ = s.Pool.Exec(cleanup, "delete from upstreams where id in (select upstream_id from upstream_egress_proxies where proxy_id=$1)", id)
			_, _ = s.Pool.Exec(cleanup, "delete from upstream_egress_proxies where proxy_id=$1", id)
			_, _ = s.Pool.Exec(cleanup, "delete from egress_proxies where id=$1", id)
		}
	})
	f.resetPorts(t)
	return f
}

// resetPorts clears any profile holding a port in this fixture's range so the
// exhaustion and allocation tests see a deterministic pool.
func (f *egressFixture) resetPorts(t *testing.T) {
	t.Helper()
	rows, e := f.store.Pool.Query(f.ctx, "select id::text from egress_proxies where inbound_port between $1 and $2", f.ports.Min, f.ports.Max)
	if e != nil {
		t.Fatal(e)
	}
	ids := []string{}
	for rows.Next() {
		var id string
		if e = rows.Scan(&id); e != nil {
			rows.Close()
			t.Fatal(e)
		}
		ids = append(ids, id)
	}
	rows.Close()
	for _, id := range ids {
		if _, e = f.store.Pool.Exec(f.ctx, "delete from upstream_egress_proxies where proxy_id=$1", id); e != nil {
			t.Fatal(e)
		}
		if _, e = f.store.Pool.Exec(f.ctx, "delete from egress_proxies where id=$1", id); e != nil {
			t.Fatal(e)
		}
	}
}

func (f *egressFixture) profile(name string, credentials json.RawMessage) EgressProxy {
	p := EgressProxy{ID: uuid.NewString(), Name: name, Protocol: "socks5", Server: "proxy.example.com", Port: 1080,
		Transport: json.RawMessage(`{"network":"ws"}`), TLS: json.RawMessage(`{"security":"tls"}`)}
	if len(credentials) > 0 {
		ciphertext, nonce, e := auth.Encrypt(f.master, string(credentials))
		if e != nil {
			panic(e)
		}
		p.Ciphertext, p.Nonce = ciphertext, nonce
	}
	f.ids = append(f.ids, p.ID)
	return p
}

func TestEgressProxyCRUDIntegration(t *testing.T) {
	f := newEgressFixture(t)
	p := f.profile("egress-crud-"+uuid.NewString()[:8], json.RawMessage(`{"username":"u","password":"p"}`))

	created, e := f.store.SaveEgressProxy(f.ctx, p, true, f.ports, f.audit)
	if e != nil {
		t.Fatal(e)
	}
	if created.HasInboundPort || created.InboundPort != 0 || created.RuntimeState != "pending" || !created.HasCredentials {
		t.Fatalf("created profile: %+v", created)
	}
	// Disabled inventory does not consume a port. Enabling allocates one.
	created.Enabled = true
	if created, e = f.store.SaveEgressProxy(f.ctx, created, false, f.ports, f.audit); e != nil {
		t.Fatal(e)
	}
	if !created.HasInboundPort || created.InboundPort != f.ports.Min {
		t.Fatalf("enabled profile did not allocate the first port: %+v", created)
	}
	// jsonb normalises formatting, so compare the decoded objects.
	for name, pair := range map[string][2]string{"transport": {string(created.Transport), `{"network":"ws"}`}, "tls": {string(created.TLS), `{"security":"tls"}`}} {
		var got, want any
		if e = json.Unmarshal([]byte(pair[0]), &got); e != nil {
			t.Fatalf("%s option object: %v", name, e)
		}
		if e = json.Unmarshal([]byte(pair[1]), &want); e != nil {
			t.Fatal(e)
		}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("%s option object: %s, want %s", name, pair[0], pair[1])
		}
	}

	// Credentials never leave through the JSON shape.
	raw, e := json.Marshal(created)
	if e != nil {
		t.Fatal(e)
	}
	for _, forbidden := range []string{"password", "ciphertext", `"p"`, "credentials_ciphertext"} {
		if strings.Contains(string(raw), forbidden) {
			t.Fatalf("JSON leaked credentials (%s): %s", forbidden, raw)
		}
	}

	credential, e := f.store.EgressProxyCredential(f.ctx, created.ID, f.master)
	if e != nil || string(credential) != `{"username":"u","password":"p"}` {
		t.Fatalf("credential decrypt: %s %v", credential, e)
	}

	read, e := f.store.EgressProxy(f.ctx, created.ID)
	if e != nil || read.Name != created.Name || !read.HasCredentials {
		t.Fatalf("read: %+v %v", read, e)
	}
	list, e := f.store.EgressProxies(f.ctx)
	if e != nil || len(list) == 0 {
		t.Fatalf("list: %d %v", len(list), e)
	}

	// Duplicate name is a field conflict, not a bare unique violation.
	duplicate := f.profile(created.Name, nil)
	duplicate.ID = uuid.NewString()
	f.ids = append(f.ids, duplicate.ID)
	var field *FieldError
	if _, e = f.store.SaveEgressProxy(f.ctx, duplicate, true, f.ports, f.audit); !errors.As(e, &field) || !errors.Is(e, ErrConflict) || field.Path != "name" {
		t.Fatalf("duplicate name = %v, want name conflict", e)
	}

	// Disable keeps the inbound port; the update path never reallocates.
	updated := created
	updated.Enabled = false
	updated.Server = "proxy2.example.com"
	after, e := f.store.SaveEgressProxy(f.ctx, updated, false, f.ports, f.audit)
	if e != nil || after.InboundPort != created.InboundPort || after.Server != "proxy2.example.com" {
		t.Fatalf("update: %+v %v", after, e)
	}
	if !after.HasCredentials {
		t.Fatal("update without credentials must keep the stored ciphertext")
	}

	// Clearing credentials removes both halves of the pair.
	cleared := after
	cleared.Ciphertext, cleared.Nonce = nil, nil
	after, e = f.store.SaveEgressProxy(f.ctx, cleared, false, f.ports, f.audit)
	if e != nil || after.HasCredentials {
		t.Fatalf("clear credentials: %+v %v", after, e)
	}
	if _, e = f.store.EgressProxyCredential(f.ctx, after.ID, f.master); !errors.Is(e, ErrNotFound) {
		t.Fatalf("credential after clear = %v, want ErrNotFound", e)
	}

	// An edit to anything that goes into the Xray outbound must schedule a swap:
	// Xray cannot alter an outbound in place, and reconcile only runs the staged
	// sequence for a row already marked `swapping`. Without this the old credential
	// or server would stay live at Xray while the API reports the new one.
	rotated := after
	if rotated.Ciphertext, rotated.Nonce, e = auth.Encrypt(f.master, `{"username":"u","password":"rotated"}`); e != nil {
		t.Fatal(e)
	}
	scheduled, e := f.store.SaveEgressProxy(f.ctx, rotated, false, f.ports, f.audit)
	if e != nil {
		t.Fatal(e)
	}
	if scheduled.RuntimeState != "swapping" || scheduled.SwapPhase != nil {
		t.Fatalf("credential edit did not schedule a swap: %+v", scheduled)
	}
	// A rename-only edit must not schedule one.
	renamed := scheduled
	renamed.Name = scheduled.Name + "-renamed"
	if again, e := f.store.SaveEgressProxy(f.ctx, renamed, false, f.ports, f.audit); e != nil {
		t.Fatal(e)
	} else if again.RuntimeState != "swapping" {
		t.Fatalf("a rename cleared the pending swap: %+v", again)
	}
	if e = f.store.SetEgressProxyState(f.ctx, scheduled.ID, EgressProxyState{RuntimeState: "ready"}, f.audit); e != nil {
		t.Fatal(e)
	}
	renamed = scheduled
	renamed.Name = scheduled.Name + "-again"
	if ready, e := f.store.SaveEgressProxy(f.ctx, renamed, false, f.ports, f.audit); e != nil {
		t.Fatal(e)
	} else if ready.RuntimeState != "ready" {
		t.Fatalf("a rename-only edit scheduled a swap: %+v", ready)
	}
	after = renamed

	// Runtime state is written only through the reconciler projection.
	phase := "route_staged"
	message := "xray reconcile failed"
	if e = f.store.SetEgressProxyState(f.ctx, after.ID, EgressProxyState{RuntimeState: "swapping", SwapPhase: &phase, LastError: &message}, f.audit); e != nil {
		t.Fatal(e)
	}
	// Enabled + swapping is effective because the route points at a live outbound.
	after.Enabled = true
	if after, e = f.store.SaveEgressProxy(f.ctx, after, false, f.ports, f.audit); e != nil {
		t.Fatal(e)
	}
	if !after.Effective || after.SwapPhase == nil || *after.SwapPhase != "route_staged" || after.LastError == nil {
		t.Fatalf("effective swapping: %+v", after)
	}
	if e = f.store.SetEgressProxyState(f.ctx, after.ID, EgressProxyState{RuntimeState: "degraded"}, f.audit); e != nil {
		t.Fatal(e)
	}
	if read, e = f.store.EgressProxy(f.ctx, after.ID); e != nil || read.Effective || read.SwapPhase != nil {
		t.Fatalf("degraded is not effective: %+v %v", read, e)
	}

	retired, e := f.store.RetireEgressProxy(f.ctx, after.ID, nil, f.audit)
	if e != nil {
		t.Fatal(e)
	}
	if retired.RetiredAt == nil || retired.RetiredBy == nil || retired.RuntimeState != "disabled" || retired.HasInboundPort || retired.Name != after.Name || !retired.Enabled {
		t.Fatalf("retired profile = %+v", retired)
	}
	if retired.NodeKey != after.NodeKey || retired.HasCredentials != after.HasCredentials {
		t.Fatalf("retire changed identity or credentials: %+v", retired)
	}
	if _, e = f.store.EgressProxy(f.ctx, after.ID); !errors.Is(e, ErrNotFound) {
		t.Fatalf("retired profile stayed visible = %v, want ErrNotFound", e)
	}
	if again, e := f.store.RetireEgressProxy(f.ctx, after.ID, nil, f.audit); e != nil || again.ID != after.ID {
		t.Fatalf("second retire = %+v %v", again, e)
	}
	if e = f.store.PurgeEgressProxy(f.ctx, after.ID, nil, f.audit); e != nil {
		t.Fatal(e)
	}
	var remaining int
	if e = f.store.Pool.QueryRow(f.ctx, "select count(*) from egress_proxies where id=$1", after.ID).Scan(&remaining); e != nil || remaining != 0 {
		t.Fatalf("profile after purge: %d %v", remaining, e)
	}
	if e = f.store.PurgeEgressProxy(f.ctx, after.ID, nil, f.audit); !errors.Is(e, ErrNotFound) {
		t.Fatalf("second purge = %v, want ErrNotFound", e)
	}
}

func TestEgressProxyPortAllocationIntegration(t *testing.T) {
	f := newEgressFixture(t)

	first, e := f.store.SaveEgressProxy(f.ctx, f.profile("egress-port-a-"+uuid.NewString()[:8], nil), true, f.ports, f.audit)
	if e != nil {
		t.Fatal(e)
	}
	second, e := f.store.SaveEgressProxy(f.ctx, f.profile("egress-port-b-"+uuid.NewString()[:8], nil), true, f.ports, f.audit)
	if e != nil {
		t.Fatal(e)
	}
	if first.HasInboundPort || second.HasInboundPort {
		t.Fatalf("disabled profiles must not consume ports: %+v %+v", first, second)
	}
	first.Enabled, second.Enabled = true, true
	if first, e = f.store.SaveEgressProxy(f.ctx, first, false, f.ports, f.audit); e != nil {
		t.Fatal(e)
	}
	if second, e = f.store.SaveEgressProxy(f.ctx, second, false, f.ports, f.audit); e != nil {
		t.Fatal(e)
	}
	if first.InboundPort != f.ports.Min || second.InboundPort != f.ports.Min+1 {
		t.Fatalf("allocation: %d then %d", first.InboundPort, second.InboundPort)
	}

	// Disabled profiles keep their port. Enabling again preserves it.
	for _, enabled := range []bool{true, false, true} {
		p := first
		p.Enabled = enabled
		if p, e = f.store.SaveEgressProxy(f.ctx, p, false, f.ports, f.audit); e != nil {
			t.Fatal(e)
		}
		if p.InboundPort != first.InboundPort {
			t.Fatalf("port changed while toggling enabled: %d then %d", first.InboundPort, p.InboundPort)
		}
	}

	// A third enable takes the last port; a fourth exhausts the range.
	third, e := f.store.SaveEgressProxy(f.ctx, f.profile("egress-port-c-"+uuid.NewString()[:8], nil), true, f.ports, f.audit)
	if e != nil {
		t.Fatal(e)
	}
	third.Enabled = true
	if third, e = f.store.SaveEgressProxy(f.ctx, third, false, f.ports, f.audit); e != nil {
		t.Fatal(e)
	}
	if third.InboundPort != f.ports.Max {
		t.Fatalf("third port = %d, want %d", third.InboundPort, f.ports.Max)
	}
	over := f.profile("egress-port-d-"+uuid.NewString()[:8], nil)
	over, e = f.store.SaveEgressProxy(f.ctx, over, true, f.ports, f.audit)
	if e != nil {
		t.Fatal(e)
	}
	over.Enabled = true
	if _, e = f.store.SaveEgressProxy(f.ctx, over, false, f.ports, f.audit); !errors.Is(e, ErrEgressPortExhausted) {
		t.Fatalf("exhaustion = %v, want ErrEgressPortExhausted", e)
	}

	// Retiring one profile releases exactly its port to the pool.
	if _, e = f.store.RetireEgressProxy(f.ctx, second.ID, nil, f.audit); e != nil {
		t.Fatal(e)
	}
	if e = f.store.PurgeEgressProxy(f.ctx, second.ID, nil, f.audit); e != nil {
		t.Fatal(e)
	}
	over.Enabled = true
	reused, e := f.store.SaveEgressProxy(f.ctx, over, false, f.ports, f.audit)
	if e != nil || reused.InboundPort != second.InboundPort {
		t.Fatalf("port reuse: %+v %v", reused, e)
	}
}

func TestEgressNodeKeyBackfillIntegration(t *testing.T) {
	f := newEgressFixture(t)
	legacy := f.profile("egress-legacy-"+uuid.NewString()[:8], json.RawMessage(`{"username":"u","password":"p"}`))
	created, e := f.store.SaveEgressProxy(f.ctx, legacy, true, f.ports, f.audit)
	if e != nil {
		t.Fatal(e)
	}
	if created.NodeKey != "" {
		t.Fatalf("the legacy fixture already had a key: %s", created.NodeKey)
	}
	if e = f.store.BackfillEgressNodeKeys(f.ctx, f.master); e != nil {
		t.Fatal(e)
	}
	backfilled, e := f.store.EgressProxy(f.ctx, created.ID)
	if e != nil || backfilled.NodeKey == "" {
		t.Fatalf("backfill: %+v %v", backfilled, e)
	}
	expected := proxyimport.Identity(proxyimport.Node{Protocol: "socks5", Server: "proxy.example.com", Port: 1080,
		Transport: json.RawMessage(`{"network":"ws"}`), TLS: json.RawMessage(`{"security":"tls"}`),
		Credentials: json.RawMessage(`{"username":"u","password":"p"}`), HasCredentials: true})
	if backfilled.NodeKey != expected {
		t.Fatalf("backfilled identity = %s, want %s", backfilled.NodeKey, expected)
	}
	duplicate := f.profile("egress-legacy-dup-"+uuid.NewString()[:8], json.RawMessage(`{"username":"u","password":"p"}`))
	duplicate.NodeKey = expected
	if _, e = f.store.SaveEgressProxy(f.ctx, duplicate, true, f.ports, f.audit); !errors.Is(e, ErrEgressProfileDuplicate) {
		t.Fatalf("duplicate identity = %v, want ErrEgressProfileDuplicate", e)
	}
}

func TestEgressProxyPortAllocationSerializedIntegration(t *testing.T) {
	f := newEgressFixture(t)
	// Concurrent enables must not take the same port: the advisory lock
	// serialises allocation inside the update transaction.
	const workers = 3
	results := make(chan EgressProxy, workers)
	errs := make(chan error, workers)
	profiles := make([]EgressProxy, 0, workers)
	for range workers {
		p, e := f.store.SaveEgressProxy(f.ctx, f.profile("egress-race-"+uuid.NewString(), nil), true, f.ports, f.audit)
		if e != nil {
			t.Fatal(e)
		}
		profiles = append(profiles, p)
	}
	for _, created := range profiles {
		go func(p EgressProxy) {
			p.Enabled = true
			p, e := f.store.SaveEgressProxy(f.ctx, p, false, f.ports, f.audit)
			results <- p
			errs <- e
		}(created)
	}
	seen := map[int]bool{}
	for range workers {
		if e := <-errs; e != nil {
			t.Fatal(e)
		}
		port := (<-results).InboundPort
		if seen[port] {
			t.Fatalf("port %d allocated twice", port)
		}
		seen[port] = true
	}
}

func TestEgressProxyRetireReferencedIntegration(t *testing.T) {
	f := newEgressFixture(t)
	created, e := f.store.SaveEgressProxy(f.ctx, f.profile("egress-bound-"+uuid.NewString()[:8], nil), true, f.ports, f.audit)
	if e != nil {
		t.Fatal(e)
	}
	upstreamID := uuid.NewString()
	if _, e = f.store.Pool.Exec(f.ctx, `insert into upstreams(id,name,base_url,api_key_ciphertext,api_key_nonce,api_key_hint)
values($1,$2,'https://example.test',$3,$4,'hint')`, upstreamID, "egress-bound-up-"+upstreamID[:8], []byte("cipher"), make([]byte, 12)); e != nil {
		t.Fatal(e)
	}
	if _, e = f.store.Pool.Exec(f.ctx, "insert into upstream_egress_proxies(upstream_id,proxy_id) values($1,$2)", upstreamID, created.ID); e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		_, _ = f.store.Pool.Exec(cleanup, "delete from upstreams where id=$1", upstreamID)
	})

	// The binding survives even when the profile is disabled, and the store
	// never clears it on disable.
	disabled := created
	disabled.Enabled = false
	if _, e = f.store.SaveEgressProxy(f.ctx, disabled, false, f.ports, f.audit); e != nil {
		t.Fatal(e)
	}
	upstream, e := f.store.Upstream(f.ctx, upstreamID)
	if e != nil || len(upstream.EgressProxyIDs) != 1 || upstream.EgressProxyIDs[0] != created.ID {
		t.Fatalf("binding after disable: %+v %v", upstream, e)
	}

	// Retire is allowed while a binding exists; the upstream fails closed.
	retired, e := f.store.RetireEgressProxy(f.ctx, created.ID, nil, f.audit)
	if e != nil || retired.RetiredAt == nil || retired.HasInboundPort {
		t.Fatalf("retire referenced = %+v %v", retired, e)
	}
	var conflict *ReferenceConflict
	if e = f.store.PurgeEgressProxy(f.ctx, created.ID, nil, f.audit); !errors.As(e, &conflict) || len(conflict.Refs) != 1 || conflict.Refs[0].ID != upstreamID {
		t.Fatalf("purge referenced = %v, want one upstream blocker", e)
	}

	if _, e = f.store.Pool.Exec(f.ctx, "delete from upstream_egress_proxies where upstream_id=$1", upstreamID); e != nil {
		t.Fatal(e)
	}
	if e = f.store.PurgeEgressProxy(f.ctx, created.ID, nil, f.audit); e != nil {
		t.Fatalf("unblocked purge: %v", e)
	}
}

func TestUpstreamEgressBindingIntegration(t *testing.T) {
	f := newEgressFixture(t)
	created, e := f.store.SaveEgressProxy(f.ctx, f.profile("egress-up-"+uuid.NewString()[:8], nil), true, f.ports, f.audit)
	if e != nil {
		t.Fatal(e)
	}
	name := "egress-upstream-" + uuid.NewString()[:8]
	upstream := Upstream{ID: uuid.NewString(), Name: name, Kind: "api_key", BaseURL: "https://example.test", AuthStyle: "bearer",
		Hint: "hint", Enabled: true, Connect: 10000, FirstByte: 90000, Idle: 300000,
		Ciphertext: []byte("cipher"), Nonce: make([]byte, 12), EgressProxyIDs: []string{created.ID}}
	saved, e := f.store.SaveUpstreamWithPort(f.ctx, upstream, true, f.ports, f.audit, true)
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		_, _ = f.store.Pool.Exec(cleanup, "delete from upstreams where id=$1", saved.ID)
	})
	if len(saved.EgressProxyIDs) != 1 || saved.EgressProxyIDs[0] != created.ID {
		t.Fatalf("saved binding: %+v", saved)
	}
	boundProfile, e := f.store.EgressProxy(f.ctx, created.ID)
	if e != nil || !boundProfile.HasInboundPort {
		t.Fatalf("binding did not reserve a port: %+v %v", boundProfile, e)
	}

	if read, e := f.store.Upstream(f.ctx, saved.ID); e != nil || len(read.EgressProxyIDs) != 1 || read.EgressProxyIDs[0] != created.ID {
		t.Fatalf("read binding: %+v %v", read, e)
	}

	// Unbinding to direct egress clears the pool.
	saved.EgressProxyIDs = []string{}
	if saved, e = f.store.SaveUpstream(f.ctx, saved, false, f.audit, true); e != nil || len(saved.EgressProxyIDs) != 0 {
		t.Fatalf("unbind: %+v %v", saved, e)
	}

	// A dangling reference is a field error, so the API answers 422 with a path
	// instead of a bare constraint failure.
	dangling := uuid.NewString()
	saved.EgressProxyIDs = []string{dangling}
	var field *FieldError
	if _, e = f.store.SaveUpstream(f.ctx, saved, false, f.audit, true); !errors.As(e, &field) || !errors.Is(e, ErrReference) || field.Path != "egress_proxy_ids" {
		t.Fatalf("dangling reference = %v, want egress_proxy_ids reference error", e)
	}
	if read, e := f.store.Upstream(f.ctx, saved.ID); e != nil || len(read.EgressProxyIDs) != 0 {
		t.Fatalf("failed write changed the binding: %+v %v", read, e)
	}
}

// A retired member stays in the join table as the tombstone that makes the
// snapshot fail closed, and the edit form round-trips it unchanged. Saving the
// upstream again must therefore succeed while adding a retired member to a
// different upstream stays a field error.
func TestRetiredEgressMemberRoundTripIntegration(t *testing.T) {
	f := newEgressFixture(t)
	created, e := f.store.SaveEgressProxy(f.ctx, f.profile("egress-ret-"+uuid.NewString()[:8], nil), true, f.ports, f.audit)
	if e != nil {
		t.Fatal(e)
	}
	upstream := Upstream{ID: uuid.NewString(), Name: "egress-ret-upstream-" + uuid.NewString()[:8], Kind: "api_key", BaseURL: "https://example.test", AuthStyle: "bearer",
		Hint: "hint", Enabled: true, Connect: 10000, FirstByte: 90000, Idle: 300000,
		Ciphertext: []byte("cipher"), Nonce: make([]byte, 12), EgressProxyIDs: []string{created.ID}}
	saved, e := f.store.SaveUpstreamWithPort(f.ctx, upstream, true, f.ports, f.audit, true)
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		_, _ = f.store.Pool.Exec(cleanup, "delete from upstreams where id=$1", saved.ID)
	})
	if _, e = f.store.RetireEgressProxy(f.ctx, created.ID, nil, f.audit); e != nil {
		t.Fatalf("retire: %v", e)
	}
	read, e := f.store.Upstream(f.ctx, saved.ID)
	if e != nil || len(read.EgressProxyIDs) != 1 || read.EgressProxyIDs[0] != created.ID {
		t.Fatalf("retired member vanished from read: %+v %v", read, e)
	}
	var revision int64
	if e = f.store.Pool.QueryRow(f.ctx, "select capabilities_revision from upstreams where id=$1", saved.ID).Scan(&revision); e != nil {
		t.Fatal(e)
	}
	saved.EgressProxyIDs = read.EgressProxyIDs
	if updated, _, e := f.store.SaveUpstreamPhaseTwo(f.ctx, saved, revision, f.audit, true); e != nil || len(updated.EgressProxyIDs) != 1 {
		t.Fatalf("round-trip save: %+v %v", updated, e)
	}
	other := upstream
	other.ID = uuid.NewString()
	other.Name = "egress-ret-other-" + uuid.NewString()[:8]
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		_, _ = f.store.Pool.Exec(cleanup, "delete from upstreams where id=$1", other.ID)
	})
	var field *FieldError
	if _, e := f.store.SaveUpstreamWithPort(f.ctx, other, true, f.ports, f.audit, true); !errors.As(e, &field) || field.Path != "egress_proxy_ids" {
		t.Fatalf("adding retired member = %v, want field error", e)
	}
}

func TestEnsureEgressPortIsIdempotentIntegration(t *testing.T) {
	f := newEgressFixture(t)
	p := f.profile("egress-ensure-"+uuid.NewString()[:8], nil)
	p.Server = "ensure-" + uuid.NewString() + ".example.com"
	created, e := f.store.SaveEgressProxy(f.ctx, p, true, f.ports, f.audit)
	if e != nil {
		t.Fatal(e)
	}
	if created.HasInboundPort {
		t.Fatalf("disabled create allocated a port: %+v", created)
	}
	if e = f.store.EnsureEgressPort(f.ctx, created.ID, f.ports, f.audit); e != nil {
		t.Fatal(e)
	}
	first, e := f.store.EgressProxy(f.ctx, created.ID)
	if e != nil || !first.HasInboundPort {
		t.Fatalf("first ensure: %+v %v", first, e)
	}
	if e = f.store.EnsureEgressPort(f.ctx, created.ID, f.ports, f.audit); e != nil {
		t.Fatal(e)
	}
	second, e := f.store.EgressProxy(f.ctx, created.ID)
	if e != nil || second.InboundPort != first.InboundPort {
		t.Fatalf("ensure changed port: %d then %d (%v)", first.InboundPort, second.InboundPort, e)
	}
	if e = f.store.ReleaseEgressPort(f.ctx, created.ID, f.audit); e != nil {
		t.Fatal(e)
	}
	released, e := f.store.EgressProxy(f.ctx, created.ID)
	if e != nil || released.HasInboundPort {
		t.Fatalf("failed binding reservation was not released: %+v %v", released, e)
	}
}

func TestBackfillLeavesDuplicateLegacyIdentityUnsetIntegration(t *testing.T) {
	f := newEgressFixture(t)
	suffix := uuid.NewString()[:8]
	first := f.profile("egress-backfill-a-"+suffix, nil)
	first.Server = "backfill-" + suffix + ".example.com"
	first.NodeKey = ""
	second := f.profile("egress-backfill-b-"+suffix, nil)
	second.Server = first.Server
	second.Protocol, second.Port, second.Transport, second.TLS = first.Protocol, first.Port, first.Transport, first.TLS
	second.NodeKey = ""
	if _, e := f.store.SaveEgressProxy(f.ctx, first, true, f.ports, f.audit); e != nil {
		t.Fatal(e)
	}
	if _, e := f.store.SaveEgressProxy(f.ctx, second, true, f.ports, f.audit); e != nil {
		t.Fatal(e)
	}
	if e := f.store.BackfillEgressNodeKeys(f.ctx, f.master); e != nil {
		t.Fatal(e)
	}
	var withKey, withoutKey int
	if e := f.store.Pool.QueryRow(f.ctx, `select count(*) filter (where node_key is not null), count(*) filter (where node_key is null) from egress_proxies where id = any($1::uuid[])`, []string{first.ID, second.ID}).Scan(&withKey, &withoutKey); e != nil {
		t.Fatal(e)
	}
	if withKey != 1 || withoutKey != 1 {
		t.Fatalf("backfill duplicate outcome: with_key=%d without_key=%d", withKey, withoutKey)
	}
}

func TestApplyProxySubscriptionRefreshStoresSourceNameIntegration(t *testing.T) {
	f := newEgressFixture(t)
	id := uuid.NewString()
	fingerprint := make([]byte, 32)
	copy(fingerprint, id)
	sub := ProxySubscription{ID: id, Name: "sub-" + id[:8], URLCiphertext: []byte("cipher"), URLNonce: make([]byte, 12),
		URLFingerprint: fingerprint, IntervalSeconds: 3600, Enabled: true}
	saved, err := f.store.SaveProxySubscription(f.ctx, sub, true, f.audit)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		_, _ = f.store.RetireProxySubscription(cleanup, saved.ID, nil, f.audit)
		_ = f.store.PurgeProxySubscription(cleanup, saved.ID, nil, f.audit)
	})
	node := proxyimport.Node{Name: "Tokyo 01", SourceName: "Tokyo 01", Protocol: "socks5", Server: "proxy.example.com", Port: 1080,
		Transport: json.RawMessage(`{"network":"tcp"}`), TLS: json.RawMessage(`{"mode":"none"}`)}
	if _, err := f.store.ApplyProxySubscriptionRefresh(f.ctx, saved.ID, []proxyimport.Node{node}, 0, f.master, f.audit); err != nil {
		t.Fatal(err)
	}
	proxies, err := f.store.EgressProxies(f.ctx)
	if err != nil {
		t.Fatal(err)
	}
	for _, proxy := range proxies {
		if proxy.SubscriptionID != nil && *proxy.SubscriptionID == saved.ID {
			if proxy.SourceName == nil || *proxy.SourceName != "Tokyo 01" {
				t.Fatalf("source_name = %v, want Tokyo 01", proxy.SourceName)
			}
			return
		}
	}
	t.Fatal("refreshed subscription node was not created")
}

func TestRetiredEgressNodeKeyBlocksReimportIntegration(t *testing.T) {
	f := newEgressFixture(t)
	suffix := uuid.NewString()[:8]
	p := f.profile("egress-retired-key-"+suffix, nil)
	p.NodeKey = "retired-key-" + suffix
	created, e := f.store.SaveEgressProxy(f.ctx, p, true, f.ports, f.audit)
	if e != nil {
		t.Fatal(e)
	}
	if _, e = f.store.RetireEgressProxy(f.ctx, created.ID, nil, f.audit); e != nil {
		t.Fatal(e)
	}
	keys, e := f.store.RetiredEgressNodeKeys(f.ctx, []string{p.NodeKey})
	if e != nil || !keys[p.NodeKey] {
		t.Fatalf("retired key lookup = %v %v", keys, e)
	}
	reimport := f.profile("egress-retired-reimport-"+suffix, nil)
	reimport.NodeKey = p.NodeKey
	if _, e = f.store.SaveEgressProxy(f.ctx, reimport, true, f.ports, f.audit); !errors.Is(e, ErrEgressProfileRetired) {
		t.Fatalf("reimport retired key = %v, want ErrEgressProfileRetired", e)
	}
	if e = f.store.PurgeEgressProxy(f.ctx, created.ID, nil, f.audit); e != nil {
		t.Fatal(e)
	}
	if keys, e = f.store.RetiredEgressNodeKeys(f.ctx, []string{p.NodeKey}); e != nil || keys[p.NodeKey] {
		t.Fatalf("key lookup after purge = %v %v", keys, e)
	}
	after, e := f.store.SaveEgressProxy(f.ctx, reimport, true, f.ports, f.audit)
	if e != nil {
		t.Fatalf("reimport after purge: %v", e)
	}
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		_, _ = f.store.Pool.Exec(cleanup, "delete from egress_proxies where id=$1", after.ID)
	})
}

func TestProxySubscriptionRetirePurgeIntegration(t *testing.T) {
	f := newEgressFixture(t)
	suffix := uuid.NewString()[:8]
	subID := uuid.NewString()
	fingerprint := make([]byte, 32)
	copy(fingerprint, subID)
	sub, e := f.store.SaveProxySubscription(f.ctx, ProxySubscription{ID: subID, Name: "retire-sub-" + suffix,
		URLCiphertext: []byte("cipher"), URLNonce: make([]byte, 12), URLFingerprint: fingerprint,
		IntervalSeconds: 3600, Enabled: true}, true, f.audit)
	if e != nil {
		t.Fatal(e)
	}
	upstreamID := uuid.NewString()
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		_, _ = f.store.Pool.Exec(cleanup, "delete from upstream_egress_proxies where upstream_id=$1", upstreamID)
		_, _ = f.store.Pool.Exec(cleanup, "delete from upstreams where id=$1", upstreamID)
		_, _ = f.store.Pool.Exec(cleanup, "delete from egress_proxies where subscription_id=$1", sub.ID)
		_, _ = f.store.Pool.Exec(cleanup, "delete from proxy_subscriptions where id=$1", sub.ID)
	})
	nodes := []proxyimport.Node{
		{Name: "Retire A " + suffix, SourceName: "Retire A " + suffix, Protocol: "socks5", Server: "retire-a-" + suffix + ".example.com", Port: 1080,
			Transport: json.RawMessage(`{"network":"tcp"}`), TLS: json.RawMessage(`{"mode":"none"}`)},
		{Name: "Retire B " + suffix, SourceName: "Retire B " + suffix, Protocol: "socks5", Server: "retire-b-" + suffix + ".example.com", Port: 1080,
			Transport: json.RawMessage(`{"network":"tcp"}`), TLS: json.RawMessage(`{"mode":"none"}`)},
	}
	if _, e = f.store.ApplyProxySubscriptionRefresh(f.ctx, sub.ID, nodes, 0, f.master, f.audit); e != nil {
		t.Fatal(e)
	}
	profiles, e := f.store.EgressProxies(f.ctx)
	if e != nil {
		t.Fatal(e)
	}
	var first EgressProxy
	for _, p := range profiles {
		if p.SubscriptionID != nil && *p.SubscriptionID == sub.ID && p.SourceName != nil && *p.SourceName == nodes[0].SourceName {
			first = p
		}
	}
	if first.ID == "" {
		t.Fatal("refreshed subscription node not found")
	}
	first.Enabled = true
	if first, e = f.store.SaveEgressProxy(f.ctx, first, false, f.ports, f.audit); e != nil || !first.HasInboundPort {
		t.Fatalf("enable node: %+v %v", first, e)
	}
	if _, e = f.store.Pool.Exec(f.ctx, `insert into upstreams(id,name,base_url,api_key_ciphertext,api_key_nonce,api_key_hint)
values($1,$2,'https://example.test',$3,$4,'hint')`, upstreamID, "retire-up-"+upstreamID[:8], []byte("cipher"), make([]byte, 12)); e != nil {
		t.Fatal(e)
	}
	if _, e = f.store.Pool.Exec(f.ctx, "insert into upstream_egress_proxies(upstream_id,proxy_id) values($1,$2)", upstreamID, first.ID); e != nil {
		t.Fatal(e)
	}
	taskBefore := 0
	if e = f.store.Pool.QueryRow(f.ctx, "select count(*) from scheduled_tasks where kind=$1", ProxySubscriptionTaskKey()).Scan(&taskBefore); e != nil {
		t.Fatal(e)
	}

	retired, e := f.store.RetireProxySubscription(f.ctx, sub.ID, nil, f.audit)
	if e != nil || retired.RetiredAt == nil || !retired.Enabled {
		t.Fatalf("retire subscription: %+v %v", retired, e)
	}
	var total, portless, disabled, enabledNodes int
	if e = f.store.Pool.QueryRow(f.ctx, `
select count(*), count(*) filter (where inbound_port is null), count(*) filter (where runtime_state='disabled'),
       count(*) filter (where enabled)
from egress_proxies where subscription_id=$1 and retired_at is not null`, sub.ID).Scan(&total, &portless, &disabled, &enabledNodes); e != nil {
		t.Fatal(e)
	}
	if total != 2 || portless != 2 || disabled != 2 || enabledNodes != 1 {
		t.Fatalf("retired nodes: total=%d portless=%d disabled=%d enabled=%d", total, portless, disabled, enabledNodes)
	}
	if list, e := f.store.ProxySubscriptions(f.ctx); e != nil {
		t.Fatal(e)
	} else {
		for _, row := range list {
			if row.ID == sub.ID {
				t.Fatal("retired subscription stayed in the live list")
			}
		}
	}
	if _, e = f.store.ProxySubscription(f.ctx, sub.ID); !errors.Is(e, ErrNotFound) {
		t.Fatalf("retired subscription detail = %v, want ErrNotFound", e)
	}
	if _, e = f.store.ApplyProxySubscriptionRefresh(f.ctx, sub.ID, nodes, 0, f.master, f.audit); !errors.Is(e, ErrNotFound) {
		t.Fatalf("refresh retired subscription = %v, want ErrNotFound", e)
	}
	if _, e = f.store.ProxySubscriptionURL(f.ctx, sub.ID, f.master); !errors.Is(e, ErrNotFound) {
		t.Fatalf("retired subscription URL = %v, want ErrNotFound", e)
	}
	var conflict *ReferenceConflict
	if e = f.store.PurgeProxySubscription(f.ctx, sub.ID, nil, f.audit); !errors.As(e, &conflict) || len(conflict.Refs) != 1 || conflict.Refs[0].ID != upstreamID {
		t.Fatalf("purge bound subscription = %v, want one upstream blocker", e)
	}
	if _, e = f.store.Pool.Exec(f.ctx, "delete from upstream_egress_proxies where upstream_id=$1", upstreamID); e != nil {
		t.Fatal(e)
	}
	if e = f.store.PurgeProxySubscription(f.ctx, sub.ID, nil, f.audit); e != nil {
		t.Fatalf("purge subscription: %v", e)
	}
	var remaining, nodesLeft, tasksAfter int
	if e = f.store.Pool.QueryRow(f.ctx, "select count(*) from proxy_subscriptions where id=$1", sub.ID).Scan(&remaining); e != nil {
		t.Fatal(e)
	}
	if e = f.store.Pool.QueryRow(f.ctx, "select count(*) from egress_proxies where subscription_id=$1", sub.ID).Scan(&nodesLeft); e != nil {
		t.Fatal(e)
	}
	if e = f.store.Pool.QueryRow(f.ctx, "select count(*) from scheduled_tasks where kind=$1", ProxySubscriptionTaskKey()).Scan(&tasksAfter); e != nil {
		t.Fatal(e)
	}
	if remaining != 0 || nodesLeft != 0 || tasksAfter != taskBefore {
		t.Fatalf("purge left rows: subscription=%d nodes=%d tasks=%d (before %d)", remaining, nodesLeft, tasksAfter, taskBefore)
	}
	if e = f.store.PurgeProxySubscription(f.ctx, sub.ID, nil, f.audit); !errors.Is(e, ErrNotFound) {
		t.Fatalf("second purge = %v, want ErrNotFound", e)
	}
}

func TestProxySubscriptionRefreshSkipsRetiredNodeIntegration(t *testing.T) {
	f := newEgressFixture(t)
	suffix := uuid.NewString()[:8]
	subID := uuid.NewString()
	fingerprint := make([]byte, 32)
	copy(fingerprint, subID)
	sub, e := f.store.SaveProxySubscription(f.ctx, ProxySubscription{ID: subID, Name: "skip-sub-" + suffix,
		URLCiphertext: []byte("cipher"), URLNonce: make([]byte, 12), URLFingerprint: fingerprint,
		IntervalSeconds: 3600, Enabled: true}, true, f.audit)
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		_, _ = f.store.RetireProxySubscription(cleanup, sub.ID, nil, f.audit)
		_ = f.store.PurgeProxySubscription(cleanup, sub.ID, nil, f.audit)
	})
	node := proxyimport.Node{Name: "Skip " + suffix, SourceName: "Skip " + suffix, Protocol: "socks5",
		Server: "skip-" + suffix + ".example.com", Port: 1080,
		Transport: json.RawMessage(`{"network":"tcp"}`), TLS: json.RawMessage(`{"mode":"none"}`)}
	if _, e = f.store.ApplyProxySubscriptionRefresh(f.ctx, sub.ID, []proxyimport.Node{node}, 0, f.master, f.audit); e != nil {
		t.Fatal(e)
	}
	// A clean snapshot without the node marks it missing, which is the only
	// state in which an active subscription node may be retired individually.
	if _, e = f.store.ApplyProxySubscriptionRefresh(f.ctx, sub.ID, nil, 0, f.master, f.audit); e != nil {
		t.Fatal(e)
	}
	profiles, e := f.store.EgressProxies(f.ctx)
	if e != nil {
		t.Fatal(e)
	}
	var target EgressProxy
	for _, p := range profiles {
		if p.SubscriptionID != nil && *p.SubscriptionID == sub.ID {
			target = p
		}
	}
	if target.ID == "" || target.SourceState != "missing" {
		t.Fatalf("missing node: %+v", target)
	}
	if _, e = f.store.RetireEgressProxy(f.ctx, target.ID, nil, f.audit); e != nil {
		t.Fatal(e)
	}
	if _, e = f.store.ApplyProxySubscriptionRefresh(f.ctx, sub.ID, []proxyimport.Node{node}, 0, f.master, f.audit); e != nil {
		t.Fatalf("refresh after node retirement: %v", e)
	}
	var rows, active int
	if e = f.store.Pool.QueryRow(f.ctx, `
select count(*), count(*) filter (where source_state='active' and retired_at is null)
from egress_proxies where subscription_id=$1`, sub.ID).Scan(&rows, &active); e != nil {
		t.Fatal(e)
	}
	if rows != 1 || active != 0 {
		t.Fatalf("refresh revived a retired node: rows=%d active=%d", rows, active)
	}
}
