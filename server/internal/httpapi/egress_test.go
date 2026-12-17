package httpapi

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/auth"
	"github.com/IvanLi-CN/token-ne/server/internal/config"
	"github.com/IvanLi-CN/token-ne/server/internal/store"
	"github.com/IvanLi-CN/token-ne/server/internal/xray"
	"github.com/google/uuid"
)

// egressRepo is an in-memory stand-in for the egress surface. It reproduces the
// store's contract: unique names, one inbound port per profile that survives
// enable/disable, a binding check on delete, and a dangling-reference check on
// upstream writes.
type egressRepo struct {
	*fakeRepo
	mu               sync.Mutex
	proxies          map[string]store.EgressProxy
	order            []string
	ports            store.PortRange
	exhaust          bool
	lastAudit        store.Audit
	saveErr          error
	bareNameConflict bool
}

func newEgressRepo() *egressRepo {
	f := &fakeRepo{admin: store.Admin{ID: uuid.NewString(), Username: "admin", SessionVersion: 1},
		models: map[string]store.Model{}, upstreams: map[string]store.Upstream{}, keys: map[string]store.Key{}}
	return &egressRepo{fakeRepo: f, proxies: map[string]store.EgressProxy{}, ports: store.PortRange{Min: 15000, Max: 15999}}
}

func (r *egressRepo) EgressProxies(context.Context) ([]store.EgressProxy, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := []store.EgressProxy{}
	for _, id := range r.order {
		if p := r.proxies[id]; p.RetiredAt == nil {
			out = append(out, p)
		}
	}
	return out, nil
}

func (r *egressRepo) EgressProxy(_ context.Context, id string) (store.EgressProxy, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	p, ok := r.proxies[id]
	if !ok || p.RetiredAt != nil {
		return store.EgressProxy{}, store.ErrNotFound
	}
	return p, nil
}

func (r *egressRepo) SaveEgressProxy(_ context.Context, p store.EgressProxy, create bool, ports store.PortRange, a store.Audit) (store.EgressProxy, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.lastAudit = a
	if r.saveErr != nil {
		return store.EgressProxy{}, r.saveErr
	}
	r.ports = ports
	for _, other := range r.proxies {
		if create && other.ID != p.ID && other.NodeKey != "" && p.NodeKey != "" && other.NodeKey == p.NodeKey && other.RetiredAt != nil {
			return store.EgressProxy{}, store.ErrEgressProfileRetired
		}
		if create && other.ID != p.ID && other.Source == "manual" && p.NodeKey != "" && other.NodeKey == p.NodeKey {
			return store.EgressProxy{}, store.ErrEgressProfileDuplicate
		}
		if other.ID != p.ID && other.Name == p.Name {
			if r.bareNameConflict {
				return store.EgressProxy{}, store.ErrConflict
			}
			return store.EgressProxy{}, &store.FieldError{Path: "name", Kind: store.ErrConflict, Reason: "an egress proxy with this name already exists"}
		}
	}
	if create {
		p.Source = "manual"
		p.SourceState = "active"
		if p.Enabled {
			if r.exhaust {
				return store.EgressProxy{}, store.ErrEgressPortExhausted
			}
			p.InboundPort, p.HasInboundPort = r.freePort(), true
			if p.InboundPort == 0 {
				return store.EgressProxy{}, store.ErrEgressPortExhausted
			}
		}
		p.RuntimeState = "pending"
		p.Created = time.Now().UTC()
		r.order = append(r.order, p.ID)
	} else {
		old, ok := r.proxies[p.ID]
		if !ok || old.RetiredAt != nil {
			return store.EgressProxy{}, store.ErrNotFound
		}
		p.Source, p.SourceState = old.Source, old.SourceState
		p.SubscriptionID, p.SourceName, p.LastSeenAt = old.SubscriptionID, old.SourceName, old.LastSeenAt
		if old.Source != "manual" {
			p.NodeKey = old.NodeKey
			p.Protocol, p.Server, p.Port = old.Protocol, old.Server, old.Port
			p.Transport, p.TLS = old.Transport, old.TLS
			p.Ciphertext, p.Nonce = old.Ciphertext, old.Nonce
		}
		p.InboundPort, p.HasInboundPort = old.InboundPort, old.HasInboundPort
		if p.Enabled && !p.HasInboundPort {
			if r.exhaust {
				return store.EgressProxy{}, store.ErrEgressPortExhausted
			}
			p.InboundPort, p.HasInboundPort = r.freePort(), true
			if p.InboundPort == 0 {
				return store.EgressProxy{}, store.ErrEgressPortExhausted
			}
		}
		p.RuntimeState, p.Created = old.RuntimeState, old.Created
	}
	p.Updated = time.Now().UTC()
	p.HasCredentials = len(p.Ciphertext) > 0
	p.Effective = p.Enabled && p.SourceState == "active" && (p.RuntimeState == "ready" || p.RuntimeState == "swapping")
	r.proxies[p.ID] = p
	return p, nil
}

func ptr[T any](v T) *T { return &v }

func (r *egressRepo) freePort() int {
	used := map[int]bool{}
	for _, p := range r.proxies {
		if p.HasInboundPort {
			used[p.InboundPort] = true
		}
	}
	for port := r.ports.Min; port <= r.ports.Max; port++ {
		if !used[port] {
			return port
		}
	}
	return 0
}

func (r *egressRepo) RetireEgressProxy(_ context.Context, id string, reason *string, a store.Audit) (store.EgressProxy, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.lastAudit = a
	p, ok := r.proxies[id]
	if !ok {
		return store.EgressProxy{}, store.ErrNotFound
	}
	if p.RetiredAt != nil {
		return p, nil
	}
	if p.Source == "subscription" && p.SourceState != "missing" {
		return store.EgressProxy{}, store.ErrEgressProfileManaged
	}
	now := time.Now().UTC()
	p.RetiredAt, p.RetiredBy, p.RetireReason = &now, &a.Actor, reason
	p.InboundPort, p.HasInboundPort = 0, false
	p.RuntimeState, p.SwapPhase = "disabled", nil
	p.Effective = false
	r.proxies[id] = p
	return p, nil
}

func (r *egressRepo) PurgeEgressProxy(_ context.Context, id string, _ *string, a store.Audit) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.lastAudit = a
	p, ok := r.proxies[id]
	if !ok {
		return store.ErrNotFound
	}
	if p.RetiredAt == nil {
		return store.ErrConflict
	}
	for _, u := range r.upstreams {
		for _, member := range u.EgressProxyIDs {
			if member == id {
				return &store.ReferenceConflict{Refs: []store.Reference{{Kind: "upstream_binding", ID: u.ID}}}
			}
		}
	}
	delete(r.proxies, id)
	filtered := r.order[:0]
	for _, existing := range r.order {
		if existing != id {
			filtered = append(filtered, existing)
		}
	}
	r.order = filtered
	return nil
}

func (r *egressRepo) RetiredEgressNodeKeys(_ context.Context, keys []string) (map[string]bool, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	want := map[string]bool{}
	for _, key := range keys {
		want[key] = true
	}
	out := map[string]bool{}
	for _, p := range r.proxies {
		if p.RetiredAt != nil && p.NodeKey != "" && want[p.NodeKey] {
			out[p.NodeKey] = true
		}
	}
	return out, nil
}

func (r *egressRepo) SetEgressProxyState(_ context.Context, id string, state store.EgressProxyState, _ store.Audit) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	p, ok := r.proxies[id]
	if !ok {
		return store.ErrNotFound
	}
	p.RuntimeState, p.SwapPhase, p.LastError = state.RuntimeState, state.SwapPhase, state.LastError
	r.proxies[id] = p
	return nil
}

func (r *egressRepo) EgressProxyCredential(context.Context, string, []byte) (json.RawMessage, error) {
	return nil, store.ErrNotFound
}

func (r *egressRepo) SaveUpstreamWithPort(ctx context.Context, u store.Upstream, create bool, ports store.PortRange, a store.Audit, defaultAllowInsecure bool) (store.Upstream, error) {
	for _, id := range u.EgressProxyIDs {
		if r.hasProxy(id) {
			if err := r.EnsureEgressPort(ctx, id, ports, a); err != nil {
				return store.Upstream{}, err
			}
		}
	}
	return r.SaveUpstream(ctx, u, create, a, defaultAllowInsecure)
}

func (r *egressRepo) SaveUpstreamPhaseTwoWithPort(ctx context.Context, u store.Upstream, _ int64, ports store.PortRange, a store.Audit, defaultAllowInsecure bool) (store.Upstream, int64, error) {
	for _, id := range u.EgressProxyIDs {
		if r.hasProxy(id) {
			if err := r.EnsureEgressPort(ctx, id, ports, a); err != nil {
				return store.Upstream{}, 0, err
			}
		}
	}
	v, err := r.SaveUpstream(ctx, u, false, a, defaultAllowInsecure)
	return v, 1, err
}

func (r *egressRepo) hasProxy(id string) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	p, ok := r.proxies[id]
	return ok && p.RetiredAt == nil
}

func (r *egressRepo) SaveUpstream(ctx context.Context, u store.Upstream, create bool, a store.Audit, defaultAllowInsecure bool) (store.Upstream, error) {
	seen := make(map[string]bool, len(u.EgressProxyIDs))
	for _, id := range u.EgressProxyIDs {
		if _, err := uuid.Parse(id); err != nil {
			return store.Upstream{}, &store.FieldError{Path: "egress_proxy_ids", Kind: store.ErrReference, Reason: "must be UUIDs"}
		}
		if seen[id] {
			return store.Upstream{}, &store.FieldError{Path: "egress_proxy_ids", Kind: store.ErrReference, Reason: "must not repeat a member"}
		}
		seen[id] = true
		r.mu.Lock()
		p, ok := r.proxies[id]
		r.mu.Unlock()
		if !ok || p.RetiredAt != nil {
			return store.Upstream{}, &store.FieldError{Path: "egress_proxy_ids", Kind: store.ErrReference, Reason: "referenced egress proxy does not exist"}
		}
	}
	return r.fakeRepo.SaveUpstream(ctx, u, create, a, defaultAllowInsecure)
}

func (r *egressRepo) EnsureEgressPort(_ context.Context, id string, ports store.PortRange, a store.Audit) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	p, ok := r.proxies[id]
	if !ok || p.RetiredAt != nil {
		return store.ErrNotFound
	}
	if p.HasInboundPort {
		return nil
	}
	for port := ports.Min; port <= ports.Max; port++ {
		used := false
		for _, other := range r.proxies {
			if other.HasInboundPort && other.InboundPort == port {
				used = true
				break
			}
		}
		if used {
			continue
		}
		p.InboundPort, p.HasInboundPort = port, true
		r.proxies[id] = p
		r.lastAudit = a
		return nil
	}
	return store.ErrEgressPortExhausted
}

type egressHarness struct {
	h      http.Handler
	repo   *egressRepo
	cfg    config.Config
	cookie *http.Cookie
}

// apiHost reports the host the probe dials, so a test can prove the default is
// not loopback without opening a socket.
func (e egressHarness) apiHost() string {
	return newAPI(e.cfg, e.repo).egressProxyHost()
}

func newEgressHarness(t *testing.T, opts EgressOptions) egressHarness {
	t.Helper()
	// Private upstreams are allowed so the binding tests do not need DNS.
	cfg := config.Config{PublicOrigin: "https://admin.example", SessionSecret: strings.Repeat("s", 32), MasterKey: make([]byte, 32),
		AllowPrivateUpstreams: true, XrayProxyPortMin: 15000, XrayProxyPortMax: 15999}
	repo := newEgressRepo()
	token, _ := auth.EncodeSession([]byte(cfg.SessionSecret), auth.Session{AdminID: repo.admin.ID, Expires: time.Now().Add(time.Hour).Unix(), Version: 1})
	if opts.NetworkReady == nil {
		opts.NetworkReady = func(context.Context) error { return nil }
	}
	return egressHarness{h: NewRouterWithEgress(cfg, repo, opts), repo: repo, cfg: cfg,
		cookie: &http.Cookie{Name: auth.CookieName, Value: token}}
}

func egressBody(extra string) string {
	return `{"name":"office-egress","protocol":"socks5","server":"proxy.example.com","port":1080,"enabled":false` + extra + `}`
}

func TestEgressProxyCRUD(t *testing.T) {
	e := newEgressHarness(t, EgressOptions{})

	if w := request(e.h, e.cfg, nil, "GET", "/api/egress-proxies", ""); w.Code != 401 {
		t.Fatalf("unauthenticated list: %d", w.Code)
	}
	w := request(e.h, e.cfg, e.cookie, "GET", "/api/egress-proxies", "")
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"data":[]`) {
		t.Fatalf("empty list: %d %s", w.Code, w.Body.String())
	}
	contract(t, "/api/egress-proxies", "GET", w)

	w = request(e.h, e.cfg, e.cookie, "POST", "/api/egress-proxies", egressBody(`,"transport":{"network":"ws","path":"/ray"},"tls":{"mode":"tls","server_name":"proxy.example.com"},"credentials":{"username":"u","password":"p"}`))
	if w.Code != 201 {
		t.Fatalf("create: %d %s", w.Code, w.Body.String())
	}
	contract(t, "/api/egress-proxies", "POST", w)
	body := w.Body.String()
	for _, forbidden := range []string{"password", `"p"`, "\"u\"", "ciphertext"} {
		if strings.Contains(body, forbidden) {
			t.Fatalf("create echoed credentials (%s): %s", forbidden, body)
		}
	}
	if !strings.Contains(body, `"has_credentials":true`) || !strings.Contains(body, `"source":"manual"`) || !strings.Contains(body, `"inbound_port":null`) || !strings.Contains(body, `"runtime_state":"pending"`) {
		t.Fatalf("create shape: %s", body)
	}
	if e.repo.lastAudit.Action != "egress_proxy.create" || e.repo.lastAudit.TargetType != "egress_proxy" {
		t.Fatalf("create audit: %+v", e.repo.lastAudit)
	}
	if strings.Contains(string(e.repo.lastAudit.Payload), "password") {
		t.Fatalf("audit payload leaked credentials: %s", e.repo.lastAudit.Payload)
	}
	if !strings.Contains(string(e.repo.lastAudit.Payload), `"source":"manual"`) || !strings.Contains(string(e.repo.lastAudit.Payload), `"source_state":"active"`) {
		t.Fatalf("audit payload lacks source metadata: %s", e.repo.lastAudit.Payload)
	}
	p, err := e.repo.EgressProxy(context.Background(), e.repo.order[0])
	if err != nil || len(p.Ciphertext) == 0 || len(p.Nonce) != 12 {
		t.Fatalf("stored credentials: %+v %v", p, err)
	}
	id := p.ID

	w = request(e.h, e.cfg, e.cookie, "GET", "/api/egress-proxies/"+id, "")
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"network":"ws"`) {
		t.Fatalf("get: %d %s", w.Code, w.Body.String())
	}
	contract(t, "/api/egress-proxies/{proxy_id}", "GET", w)

	// credentials omitted keeps the stored ciphertext; transport omitted keeps
	// the stored options.
	w = request(e.h, e.cfg, e.cookie, "PUT", "/api/egress-proxies/"+id, `{"name":"office-egress","protocol":"socks5","server":"proxy.example.com","port":1080,"enabled":false}`)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"has_credentials":true`) || !strings.Contains(w.Body.String(), `"network":"ws"`) {
		t.Fatalf("update keeping credentials: %d %s", w.Code, w.Body.String())
	}
	contract(t, "/api/egress-proxies/{proxy_id}", "PUT", w)

	w = request(e.h, e.cfg, e.cookie, "PUT", "/api/egress-proxies/"+id, `{"name":"office-egress","protocol":"socks5","server":"proxy.example.com","port":1080,"enabled":false,"credentials":null}`)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"has_credentials":false`) {
		t.Fatalf("clearing credentials: %d %s", w.Code, w.Body.String())
	}
	if p, _ = e.repo.EgressProxy(context.Background(), id); len(p.Ciphertext) != 0 {
		t.Fatalf("ciphertext survived a clear: %+v", p)
	}

	w = request(e.h, e.cfg, e.cookie, "GET", "/api/egress-proxies/"+uuid.NewString(), "")
	if w.Code != 404 {
		t.Fatalf("unknown profile: %d %s", w.Code, w.Body.String())
	}

	w = request(e.h, e.cfg, e.cookie, "DELETE", "/api/egress-proxies/"+id, "")
	if w.Code != 204 || w.Body.Len() != 0 {
		t.Fatalf("retire: %d %s", w.Code, w.Body.String())
	}
	if e.repo.lastAudit.Action != "egress_proxy.retire" {
		t.Fatalf("retire audit: %+v", e.repo.lastAudit)
	}
	if w = request(e.h, e.cfg, e.cookie, "GET", "/api/egress-proxies/"+id, ""); w.Code != 404 {
		t.Fatalf("retired profile detail: %d %s", w.Code, w.Body.String())
	}
	if w = request(e.h, e.cfg, e.cookie, "DELETE", "/api/egress-proxies/"+id, ""); w.Code != 204 {
		t.Fatalf("retire twice: %d %s", w.Code, w.Body.String())
	}
	if w = request(e.h, e.cfg, e.cookie, "POST", "/api/egress-proxies/"+id+"/purge", `{"reason":"cleanup"}`); w.Code != 204 || w.Body.Len() != 0 {
		t.Fatalf("purge: %d %s", w.Code, w.Body.String())
	}
	if e.repo.lastAudit.Action != "egress_proxy.purge" {
		t.Fatalf("purge audit: %+v", e.repo.lastAudit)
	}
	contract(t, "/api/egress-proxies/{proxy_id}/purge", "POST", w)
	if w = request(e.h, e.cfg, e.cookie, "POST", "/api/egress-proxies/"+id+"/purge", ""); w.Code != 404 {
		t.Fatalf("purge twice: %d %s", w.Code, w.Body.String())
	}
}

func TestMissingSubscriptionNodeCanBeRetired(t *testing.T) {
	e := newEgressHarness(t, EgressOptions{})
	missing := store.EgressProxy{ID: uuid.NewString(), Name: "missing-node", Protocol: "socks5", Server: "proxy.example.com", Port: 1080,
		Transport: json.RawMessage(`{}`), TLS: json.RawMessage(`{}`), Source: "subscription", SourceState: "missing"}
	active := store.EgressProxy{ID: uuid.NewString(), Name: "active-node", Protocol: "socks5", Server: "proxy.example.com", Port: 1080,
		Transport: json.RawMessage(`{}`), TLS: json.RawMessage(`{}`), Source: "subscription", SourceState: "active"}
	e.repo.proxies[missing.ID] = missing
	e.repo.proxies[active.ID] = active
	if w := request(e.h, e.cfg, e.cookie, "DELETE", "/api/egress-proxies/"+active.ID, ""); w.Code != 409 || !strings.Contains(w.Body.String(), "egress_profile_managed") {
		t.Fatalf("active subscription retire: %d %s", w.Code, w.Body.String())
	}
	if w := request(e.h, e.cfg, e.cookie, "DELETE", "/api/egress-proxies/"+missing.ID, ""); w.Code != 204 {
		t.Fatalf("missing subscription retire: %d %s", w.Code, w.Body.String())
	}
}

func TestEgressProxySubscriptionGuards(t *testing.T) {
	e := newEgressHarness(t, EgressOptions{})
	active := store.EgressProxy{ID: uuid.NewString(), Name: "sub-active", Protocol: "socks5", Server: "proxy.example.com", Port: 1080,
		Transport: json.RawMessage(`{}`), TLS: json.RawMessage(`{}`), Source: "subscription", SourceState: "active", SubscriptionID: ptr("sub")}
	missing := store.EgressProxy{ID: uuid.NewString(), Name: "sub-missing", Protocol: "socks5", Server: "proxy.example.com", Port: 1080,
		Transport: json.RawMessage(`{}`), TLS: json.RawMessage(`{}`), Source: "subscription", SourceState: "missing", SubscriptionID: ptr("sub")}
	e.repo.proxies[active.ID] = active
	e.repo.proxies[missing.ID] = missing
	w := request(e.h, e.cfg, e.cookie, "PUT", "/api/egress-proxies/"+active.ID, `{"name":"sub-active","protocol":"socks5","server":"other.example.com","port":1080,"enabled":false}`)
	if w.Code != 422 || !strings.Contains(w.Body.String(), "egress_profile_read_only") {
		t.Fatalf("read-only subscription: %d %s", w.Code, w.Body.String())
	}
	w = request(e.h, e.cfg, e.cookie, "PUT", "/api/egress-proxies/"+missing.ID, `{"name":"sub-missing","protocol":"socks5","server":"proxy.example.com","port":1080,"enabled":true}`)
	if w.Code != 409 || !strings.Contains(w.Body.String(), "egress_profile_missing") {
		t.Fatalf("missing enable: %d %s", w.Code, w.Body.String())
	}
}

func TestEgressProxyTestWithoutPort(t *testing.T) {
	e := newEgressHarness(t, EgressOptions{})
	if w := request(e.h, e.cfg, e.cookie, "POST", "/api/egress-proxies", egressBody("")); w.Code != 201 {
		t.Fatalf("create: %d %s", w.Code, w.Body.String())
	}
	id := e.repo.order[0]
	w := request(e.h, e.cfg, e.cookie, "POST", "/api/egress-proxies/"+id+"/test", "")
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"ok":false`) ||
		!strings.Contains(w.Body.String(), `"error_class":"not_ready"`) || !strings.Contains(w.Body.String(), `"status":null`) {
		t.Fatalf("test without port: %d %s", w.Code, w.Body.String())
	}
	contract(t, "/api/egress-proxies/{proxy_id}/test", "POST", w)
	found := false
	for _, audit := range e.repo.audits {
		if audit.Action == "egress_proxy.test" && audit.TargetID != nil && *audit.TargetID == id {
			found = true
		}
	}
	if !found {
		t.Fatalf("not-ready test did not audit: %+v", e.repo.audits)
	}
}

func TestEgressProxyClosedFields(t *testing.T) {
	e := newEgressHarness(t, EgressOptions{})
	cases := []struct {
		name, body, path string
	}{
		{"unknown protocol", `{"name":"p","protocol":"socks4","server":"h","port":1080,"enabled":false}`, "protocol"},
		{"unknown transport network", egressBody(`,"transport":{"network":"quic"}`), "transport.network"},
		{"unknown transport field", egressBody(`,"transport":{"network":"ws","sni":"x"}`), "transport.sni"},
		{"unknown tls mode", egressBody(`,"tls":{"mode":"xtls"}`), "tls.mode"},
		{"unknown tls field", egressBody(`,"tls":{"mode":"tls","pin_sha256":"x"}`), "tls.pin_sha256"},
		{"reality without key", egressBody(`,"tls":{"mode":"reality","server_name":"www.example.com"}`), "tls.public_key"},
		{"port range", `{"name":"p","protocol":"socks5","server":"h","port":70000,"enabled":false}`, "port"},
		{"missing server", `{"name":"p","protocol":"socks5","server":"","port":1080,"enabled":false}`, "server"},
		{"transport not object", egressBody(`,"transport":[]`), "transport"},
		{"credentials not object", egressBody(`,"credentials":"secret"`), "credentials"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			w := request(e.h, e.cfg, e.cookie, "POST", "/api/egress-proxies", tc.body)
			if w.Code != 422 || !strings.Contains(w.Body.String(), `"path":"`+tc.path+`"`) {
				t.Fatalf("%s: %d %s", tc.path, w.Code, w.Body.String())
			}
			contract(t, "/api/egress-proxies", "POST", w)
		})
	}
	if w := request(e.h, e.cfg, e.cookie, "POST", "/api/egress-proxies", `{"name":"p","protocol":"socks5","server":"h","port":1080}`); w.Code != 422 || !strings.Contains(w.Body.String(), `"path":"enabled"`) {
		t.Fatalf("missing enabled: %d %s", w.Code, w.Body.String())
	}
	if len(e.repo.proxies) != 0 {
		t.Fatalf("invalid input created profiles: %+v", e.repo.proxies)
	}
}

func TestEgressProxyConflicts(t *testing.T) {
	e := newEgressHarness(t, EgressOptions{})
	if w := request(e.h, e.cfg, e.cookie, "POST", "/api/egress-proxies", egressBody("")); w.Code != 201 {
		t.Fatalf("create: %d %s", w.Code, w.Body.String())
	}
	w := request(e.h, e.cfg, e.cookie, "POST", "/api/egress-proxies", egressBody(`,"name":"office-identity"`))
	if w.Code != 409 || !strings.Contains(w.Body.String(), "egress_profile_duplicate") {
		t.Fatalf("duplicate identity: %d %s", w.Code, w.Body.String())
	}
	w = request(e.h, e.cfg, e.cookie, "POST", "/api/egress-proxies", egressBody(`,"name":"office-egress"`))
	if w.Code != 409 || !strings.Contains(w.Body.String(), "egress_profile_duplicate") {
		t.Fatalf("duplicate name and identity: %d %s", w.Code, w.Body.String())
	}
	contract(t, "/api/egress-proxies", "POST", w)

	id := e.repo.order[0]
	upstreamID := uuid.NewString()
	e.repo.upstreams[upstreamID] = store.Upstream{ID: upstreamID, Name: "bound", EgressProxyIDs: []string{id}}
	w = request(e.h, e.cfg, e.cookie, "DELETE", "/api/egress-proxies/"+id, "")
	if w.Code != 204 {
		t.Fatalf("retire referenced: %d %s", w.Code, w.Body.String())
	}
	contract(t, "/api/egress-proxies/{proxy_id}", "DELETE", w)
	w = request(e.h, e.cfg, e.cookie, "POST", "/api/egress-proxies/"+id+"/purge", "")
	if w.Code != 409 || !strings.Contains(w.Body.String(), `"path":"references[0]"`) {
		t.Fatalf("purge referenced: %d %s", w.Code, w.Body.String())
	}
	contract(t, "/api/egress-proxies/{proxy_id}/purge", "POST", w)

	delete(e.repo.upstreams, upstreamID)
	if w = request(e.h, e.cfg, e.cookie, "POST", "/api/egress-proxies/"+id+"/purge", ""); w.Code != 204 {
		t.Fatalf("unblocked purge: %d %s", w.Code, w.Body.String())
	}
	// Re-importing a retired node identity is a 409 until the row is purged.
	created := request(e.h, e.cfg, e.cookie, "POST", "/api/egress-proxies", egressBody(`,"name":"retired-key"`))
	if created.Code != 201 {
		t.Fatalf("create retired-key profile: %d %s", created.Code, created.Body.String())
	}
	retiredID := strings.Split(strings.Split(created.Body.String(), `"id":"`)[1], `"`)[0]
	if w = request(e.h, e.cfg, e.cookie, "DELETE", "/api/egress-proxies/"+retiredID, ""); w.Code != 204 {
		t.Fatalf("retire retired-key profile: %d %s", w.Code, w.Body.String())
	}
	if w = request(e.h, e.cfg, e.cookie, "POST", "/api/egress-proxies", egressBody(`,"name":"retired-key-2"`)); w.Code != 409 || !strings.Contains(w.Body.String(), "egress_profile_retired") {
		t.Fatalf("re-import retired identity: %d %s", w.Code, w.Body.String())
	}
	contract(t, "/api/egress-proxies", "POST", w)
	e.repo.exhaust = true
	w = request(e.h, e.cfg, e.cookie, "POST", "/api/egress-proxies", egressBody(`,"name":"second","server":"second.example.com"`))
	if w.Code != 201 {
		t.Fatalf("disabled create with exhausted range: %d %s", w.Code, w.Body.String())
	}
	secondID := strings.Split(strings.Split(w.Body.String(), `"id":"`)[1], `"`)[0]
	w = request(e.h, e.cfg, e.cookie, "PUT", "/api/egress-proxies/"+secondID, `{"name":"second","protocol":"socks5","server":"second.example.com","port":1080,"enabled":true}`)
	if w.Code != 409 || !strings.Contains(w.Body.String(), "port range is exhausted") {
		t.Fatalf("port exhaustion on enable: %d %s", w.Code, w.Body.String())
	}
	if !strings.Contains(w.Body.String(), `"code":"egress_port_exhausted"`) {
		t.Fatalf("port exhaustion code: %s", w.Body.String())
	}
	if p := e.repo.proxies[secondID]; p.Enabled || p.HasInboundPort {
		t.Fatalf("failed enable left half-enabled profile: %+v", p)
	}
	contract(t, "/api/egress-proxies/{proxy_id}", "PUT", w)
}

// xhttpEgressBody wraps a transport object in a VLESS profile, because XHTTP is
// a VLESS-only transport.
func xhttpEgressBody(transport string) string {
	return `{"name":"x","protocol":"vless","server":"p.example","port":443,"enabled":false,"transport":` + transport + `}`
}

// TestEgressProxyXHTTPOptionParity keeps the write path from persisting a
// transport/TLS combination the renderer's SplitHTTPConfig.Build rejects.
func TestEgressProxyXHTTPOptionParity(t *testing.T) {
	cases := []struct {
		name string
		body string
		path string
	}{
		{"mode on ws", egressBody(`,"transport":{"network":"ws","path":"/p","mode":"auto"}`), "transport.mode"},
		{"extra on ws", egressBody(`,"transport":{"network":"ws","path":"/p","extra":{"xmux":{"maxConnections":4}}}`), "transport.extra"},
		{"mode on default tcp", egressBody(`,"transport":{"mode":"auto"}`), "transport.mode"},
		{"extra on default tcp", egressBody(`,"transport":{"extra":{"xmux":{"maxConnections":4}}}`), "transport.extra"},
		{"xhttp non-vless", `{"name":"p","protocol":"socks5","server":"h","port":1080,"enabled":false,"transport":{"network":"xhttp"}}`, "transport.network"},
		{"xhttp GET outside packet-up", xhttpEgressBody(`{"network":"xhttp","mode":"stream-one","extra":{"uplinkHTTPMethod":"GET"}}`), "transport.extra.uplinkHTTPMethod"},
		{"xhttp uplink cookie outside packet-up", xhttpEgressBody(`{"network":"xhttp","extra":{"uplinkDataPlacement":"cookie"}}`), "transport.extra.uplinkDataPlacement"},
		{"xhttp xmux exclusion", xhttpEgressBody(`{"network":"xhttp","extra":{"xmux":{"maxConnections":4,"maxConcurrency":8}}}`), "transport.extra.xmux"},
		{"xhttp padding enum", xhttpEgressBody(`{"network":"xhttp","extra":{"xPaddingPlacement":"body"}}`), "transport.extra.xPaddingPlacement"},
		{"xhttp negative header limit", xhttpEgressBody(`{"network":"xhttp","extra":{"serverMaxHeaderBytes":-1}}`), "transport.extra.serverMaxHeaderBytes"},
		{"xhttp unknown extra key", xhttpEgressBody(`{"network":"xhttp","extra":{"bogus":true}}`), "transport.extra.bogus"},
		{"vless xhttp flow", `{"name":"p","protocol":"vless","server":"h","port":443,"enabled":false,"transport":{"network":"xhttp"},"credentials":{"uuid":"11111111-1111-4111-8111-111111111111","flow":"xtls-rprx-vision"}}`, "credentials.flow"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			e := newEgressHarness(t, EgressOptions{})
			w := request(e.h, e.cfg, e.cookie, "POST", "/api/egress-proxies", tc.body)
			if w.Code != 422 || !strings.Contains(w.Body.String(), `"path":"`+tc.path+`"`) {
				t.Fatalf("%s: %d %s", tc.path, w.Code, w.Body.String())
			}
			if len(e.repo.proxies) != 0 {
				t.Fatalf("invalid input created profiles: %+v", e.repo.proxies)
			}
		})
	}

	// The same options are accepted in packet-up mode and render cleanly.
	e := newEgressHarness(t, EgressOptions{})
	body := `{"name":"x","protocol":"vless","server":"p.example","port":443,"enabled":true,"transport":{"network":"xhttp","host":"p.example","path":"/x","mode":"packet-up","extra":{"uplinkHTTPMethod":"GET","uplinkDataPlacement":"cookie","xmux":{"maxConnections":4}}},"tls":{"mode":"tls","server_name":"p.example"},"credentials":{"uuid":"11111111-1111-4111-8111-111111111111"}}`
	if w := request(e.h, e.cfg, e.cookie, "POST", "/api/egress-proxies", body); w.Code != 201 {
		t.Fatalf("valid xhttp: %d %s", w.Code, w.Body.String())
	}
	p := e.repo.proxies[e.repo.order[0]]
	if _, err := xray.Render(xray.Desired{
		Profile: xray.Profile{ID: p.ID, Protocol: xray.Protocol(p.Protocol), Server: p.Server, Port: p.Port,
			Transport: p.Transport, TLS: p.TLS, InboundPort: p.InboundPort, Enabled: true},
		Credentials: credentialsFor(t, p.Protocol),
	}); err != nil {
		t.Fatalf("the renderer rejects a stored xhttp profile: %v", err)
	}
}

func TestEgressProxyEnableRequiresNetwork(t *testing.T) {
	networkErr := errors.New("CORE_NETWORKS does not include token_ne_egress")
	e := newEgressHarness(t, EgressOptions{NetworkReady: func(context.Context) error { return networkErr }})

	w := request(e.h, e.cfg, e.cookie, "POST", "/api/egress-proxies", `{"name":"p","protocol":"socks5","server":"h","port":1080,"enabled":true}`)
	if w.Code != 409 || !strings.Contains(w.Body.String(), `"path":"enabled"`) {
		t.Fatalf("enable without network: %d %s", w.Code, w.Body.String())
	}
	contract(t, "/api/egress-proxies", "POST", w)
	if len(e.repo.proxies) != 0 {
		t.Fatal("a refused enable must not create the profile")
	}

	// Disabled creation needs no network, but a later enable does.
	if w = request(e.h, e.cfg, e.cookie, "POST", "/api/egress-proxies", egressBody("")); w.Code != 201 {
		t.Fatalf("disabled create: %d %s", w.Code, w.Body.String())
	}
	id := e.repo.order[0]
	if w = request(e.h, e.cfg, e.cookie, "PUT", "/api/egress-proxies/"+id, `{"name":"office-egress","protocol":"socks5","server":"proxy.example.com","port":1080,"enabled":true}`); w.Code != 409 {
		t.Fatalf("enable existing: %d %s", w.Code, w.Body.String())
	}
}

func TestEgressProxyPortStableAcrossToggle(t *testing.T) {
	e := newEgressHarness(t, EgressOptions{})
	if w := request(e.h, e.cfg, e.cookie, "POST", "/api/egress-proxies", egressBody("")); w.Code != 201 {
		t.Fatalf("create: %d %s", w.Code, w.Body.String())
	}
	id := e.repo.order[0]
	if e.repo.proxies[id].HasInboundPort {
		t.Fatal("disabled create allocated a port")
	}
	if w := request(e.h, e.cfg, e.cookie, "PUT", "/api/egress-proxies/"+id, `{"name":"office-egress","protocol":"socks5","server":"proxy.example.com","port":1080,"enabled":true}`); w.Code != 200 {
		t.Fatalf("first enable: %d %s", w.Code, w.Body.String())
	}
	created := e.repo.proxies[id].InboundPort
	if created == 0 {
		t.Fatal("first enable did not allocate a port")
	}

	for _, enabled := range []string{"false", "true", "false"} {
		body := `{"name":"office-egress","protocol":"socks5","server":"proxy.example.com","port":1080,"enabled":` + enabled + `}`
		w := request(e.h, e.cfg, e.cookie, "PUT", "/api/egress-proxies/"+id, body)
		if w.Code != 200 {
			t.Fatalf("toggle %s: %d %s", enabled, w.Code, w.Body.String())
		}
	}
	if got := e.repo.proxies[id].InboundPort; got != created {
		t.Fatalf("inbound port changed on toggle: %d then %d", created, got)
	}
	// A second profile takes the next port; the first profile still holds its.
	if w := request(e.h, e.cfg, e.cookie, "POST", "/api/egress-proxies", egressBody(`,"name":"second","server":"second.example.com"`)); w.Code != 201 {
		t.Fatalf("second create: %d %s", w.Code, w.Body.String())
	}
	secondID := e.repo.order[1]
	if w := request(e.h, e.cfg, e.cookie, "PUT", "/api/egress-proxies/"+secondID, `{"name":"second","protocol":"socks5","server":"second.example.com","port":1080,"enabled":true}`); w.Code != 200 {
		t.Fatalf("second enable: %d %s", w.Code, w.Body.String())
	}
	second := e.repo.proxies[e.repo.order[1]].InboundPort
	if second == created || second != created+1 {
		t.Fatalf("second profile port: %d after %d", second, created)
	}
}

func TestUpstreamEgressBinding(t *testing.T) {
	e := newEgressHarness(t, EgressOptions{})
	base := `,"kind":"api_key","base_url":"https://api.example/v1","auth_style":"bearer","api_key":"secret-value-1234","enabled":true,"models":[]`

	// 悬空成员是字段错误，路径指向池字段。
	dangling := uuid.NewString()
	w := request(e.h, e.cfg, e.cookie, "POST", "/api/upstreams", `{"name":"u"`+base+`,"egress_proxy_ids":["`+dangling+`"]}`)
	if w.Code != 422 || !strings.Contains(w.Body.String(), `"path":"egress_proxy_ids"`) {
		t.Fatalf("dangling member: %d %s", w.Code, w.Body.String())
	}

	// 空池表示直连，响应带空数组与默认策略。
	w = request(e.h, e.cfg, e.cookie, "POST", "/api/upstreams", `{"name":"u"`+base+`}`)
	if w.Code != 201 || !strings.Contains(w.Body.String(), `"egress_proxy_ids":[]`) ||
		!strings.Contains(w.Body.String(), `"egress_selection":"sticky"`) {
		t.Fatalf("direct create: %d %s", w.Code, w.Body.String())
	}
	directID := w.Body.String()
	upstreamID := directID[strings.Index(directID, `"id":"`)+6:]
	upstreamID = upstreamID[:strings.Index(upstreamID, `"`)]

	if w = request(e.h, e.cfg, e.cookie, "POST", "/api/egress-proxies", egressBody(`,"name":"bound-target"`)); w.Code != 201 {
		t.Fatalf("profile create: %d %s", w.Code, w.Body.String())
	}
	proxyID := e.repo.order[0]
	w = request(e.h, e.cfg, e.cookie, "PUT", "/api/upstreams/"+upstreamID, `{"name":"u"`+base+`,"egress_proxy_ids":["`+proxyID+`"],"egress_selection":"lru","capabilities_revision":1,"image_max_attempts":1}`)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"egress_proxy_ids":["`+proxyID+`"]`) ||
		!strings.Contains(w.Body.String(), `"egress_selection":"lru"`) {
		t.Fatalf("bind profile: %d %s", w.Code, w.Body.String())
	}
	contract(t, "/api/upstreams/{upstream_id}", "PUT", w)

	w = request(e.h, e.cfg, e.cookie, "GET", "/api/upstreams/"+upstreamID, "")
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"egress_proxy_ids":["`+proxyID+`"]`) {
		t.Fatalf("echo binding: %d %s", w.Code, w.Body.String())
	}
	contract(t, "/api/upstreams/{upstream_id}", "GET", w)

	// 已删除的单值字段必须显式报错：静默忽略会清空已有池并把上游改成直连。
	w = request(e.h, e.cfg, e.cookie, "PUT", "/api/upstreams/"+upstreamID, `{"name":"u"`+base+`,"egress_proxy_id":"`+proxyID+`","capabilities_revision":1,"image_max_attempts":1}`)
	if w.Code != 422 || !strings.Contains(w.Body.String(), `"path":"egress_proxy_ids"`) {
		t.Fatalf("legacy single binding: %d %s", w.Code, w.Body.String())
	}
	w = request(e.h, e.cfg, e.cookie, "GET", "/api/upstreams/"+upstreamID, "")
	if !strings.Contains(w.Body.String(), `"egress_proxy_ids":["`+proxyID+`"]`) {
		t.Fatalf("legacy write cleared the pool: %s", w.Body.String())
	}

	// 显式 null 不是空池的写法；清空绑定必须发 []。
	w = request(e.h, e.cfg, e.cookie, "PUT", "/api/upstreams/"+upstreamID, `{"name":"u"`+base+`,"egress_proxy_ids":null,"capabilities_revision":1,"image_max_attempts":1}`)
	if w.Code != 422 || !strings.Contains(w.Body.String(), `"path":"egress_proxy_ids"`) {
		t.Fatalf("null pool: %d %s", w.Code, w.Body.String())
	}
	// 显式 null 的策略也不能悄悄回退成 sticky：既有 lru 必须保持不变。
	w = request(e.h, e.cfg, e.cookie, "PUT", "/api/upstreams/"+upstreamID, `{"name":"u"`+base+`,"egress_proxy_ids":["`+proxyID+`"],"egress_selection":null,"capabilities_revision":1,"image_max_attempts":1}`)
	if w.Code != 422 || !strings.Contains(w.Body.String(), `"path":"egress_selection"`) {
		t.Fatalf("null selection: %d %s", w.Code, w.Body.String())
	}
	w = request(e.h, e.cfg, e.cookie, "GET", "/api/upstreams/"+upstreamID, "")
	if !strings.Contains(w.Body.String(), `"egress_selection":"lru"`) {
		t.Fatalf("null selection rewrote the policy: %s", w.Body.String())
	}

	// 空数组解绑，回到直连，不残留成员。
	w = request(e.h, e.cfg, e.cookie, "PUT", "/api/upstreams/"+upstreamID, `{"name":"u"`+base+`,"egress_proxy_ids":[],"capabilities_revision":1,"image_max_attempts":1}`)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"egress_proxy_ids":[]`) {
		t.Fatalf("unbind: %d %s", w.Code, w.Body.String())
	}

	// 非 UUID 成员是校验失败，不是存储错误。
	w = request(e.h, e.cfg, e.cookie, "PUT", "/api/upstreams/"+upstreamID, `{"name":"u"`+base+`,"egress_proxy_ids":["not-a-uuid"],"capabilities_revision":1,"image_max_attempts":1}`)
	if w.Code != 422 || !strings.Contains(w.Body.String(), `"path":"egress_proxy_ids"`) {
		t.Fatalf("invalid uuid: %d %s", w.Code, w.Body.String())
	}

	// 同一成员不能在池里重复。
	w = request(e.h, e.cfg, e.cookie, "PUT", "/api/upstreams/"+upstreamID, `{"name":"u"`+base+`,"egress_proxy_ids":["`+proxyID+`","`+proxyID+`"],"capabilities_revision":1,"image_max_attempts":1}`)
	if w.Code != 422 || !strings.Contains(w.Body.String(), `"path":"egress_proxy_ids"`) {
		t.Fatalf("duplicate member: %d %s", w.Code, w.Body.String())
	}

	// 未知策略带上自己的路径，不被静默改写成默认值。
	w = request(e.h, e.cfg, e.cookie, "PUT", "/api/upstreams/"+upstreamID, `{"name":"u"`+base+`,"egress_proxy_ids":["`+proxyID+`"],"egress_selection":"round_robin","capabilities_revision":1,"image_max_attempts":1}`)
	if w.Code != 422 || !strings.Contains(w.Body.String(), `"path":"egress_selection"`) {
		t.Fatalf("invalid selection: %d %s", w.Code, w.Body.String())
	}
}

func TestEgressProxyTestClassification(t *testing.T) {
	probe := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/forbidden" {
			w.WriteHeader(403)
			return
		}
		w.WriteHeader(204)
	}))
	defer probe.Close()

	cases := []struct {
		name, target string
		transport    func(store.EgressProxy) (http.RoundTripper, error)
		wantOK       bool
		wantClass    string
	}{
		{"success", probe.URL, directTransport, true, ""},
		{"non-2xx", probe.URL + "/forbidden", directTransport, false, "http_status"},
		{"dns", probe.URL, func(store.EgressProxy) (http.RoundTripper, error) {
			return roundTripFunc(func(*http.Request) (*http.Response, error) {
				return nil, &net.OpError{Op: "dial", Net: "tcp", Err: &net.DNSError{Err: "no such host", Name: "probe.invalid"}}
			}), nil
		}, false, "dns"},
		{"proxy handshake", probe.URL, func(store.EgressProxy) (http.RoundTripper, error) {
			return roundTripFunc(func(*http.Request) (*http.Response, error) {
				return nil, &net.OpError{Op: "proxyconnect", Net: "tcp", Err: errors.New("socks connect tcp: unexpected status")}
			}), nil
		}, false, "proxy_handshake"},
		{"timeout", probe.URL, func(store.EgressProxy) (http.RoundTripper, error) {
			return roundTripFunc(func(*http.Request) (*http.Response, error) {
				return nil, &net.OpError{Op: "dial", Net: "tcp", Err: timeoutError{}}
			}), nil
		}, false, "timeout"},
		{"connect", probe.URL, func(store.EgressProxy) (http.RoundTripper, error) {
			return roundTripFunc(func(*http.Request) (*http.Response, error) {
				return nil, &net.OpError{Op: "dial", Net: "tcp", Err: errors.New("connection refused")}
			}), nil
		}, false, "connect"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var probeKind, probeID string
			var probeOK bool
			var probeDetail *string
			e := newEgressHarness(t, EgressOptions{ProbeURL: tc.target, Transport: tc.transport,
				ProbeSink: func(kind, id string, ok bool, _ time.Time, detail *string) {
					probeKind, probeID, probeOK, probeDetail = kind, id, ok, detail
				}})
			if w := request(e.h, e.cfg, e.cookie, "POST", "/api/egress-proxies", egressBody("")); w.Code != 201 {
				t.Fatalf("create: %d %s", w.Code, w.Body.String())
			}
			id := e.repo.order[0]
			profile := e.repo.proxies[id]
			profile.InboundPort, profile.HasInboundPort = 15123, true
			e.repo.proxies[id] = profile
			w := request(e.h, e.cfg, e.cookie, "POST", "/api/egress-proxies/"+id+"/test", "")
			if w.Code != 200 {
				t.Fatalf("test: %d %s", w.Code, w.Body.String())
			}
			contract(t, "/api/egress-proxies/{proxy_id}/test", "POST", w)
			body := w.Body.String()
			if tc.wantOK {
				if !strings.Contains(body, `"ok":true`) || !strings.Contains(body, `"error_class":null`) || !strings.Contains(body, `"status":204`) {
					t.Fatalf("success shape: %s", body)
				}
			} else {
				if !strings.Contains(body, `"ok":false`) || !strings.Contains(body, `"error_class":"`+tc.wantClass+`"`) {
					t.Fatalf("%s classification: %s", tc.wantClass, body)
				}
			}
			if strings.Contains(body, "proxy.example.com") || strings.Contains(body, "password") {
				t.Fatalf("test response leaked proxy coordinates: %s", body)
			}
			tested := false
			for _, audit := range e.repo.audits {
				tested = tested || audit.Action == "egress_proxy.test"
			}
			if !tested {
				t.Fatalf("missing test audit: %+v", e.repo.audits)
			}
			if probeKind != "egress" || probeID != id || probeOK != tc.wantOK {
				t.Fatalf("probe sink = %s/%s/%v", probeKind, probeID, probeOK)
			}
			if !tc.wantOK && (probeDetail == nil || *probeDetail != tc.wantClass) {
				t.Fatalf("probe detail = %v", probeDetail)
			}
		})
	}
	if w := request(newEgressHarness(t, EgressOptions{}).h, config.Config{PublicOrigin: "https://admin.example", SessionSecret: strings.Repeat("s", 32)}, nil, "GET", "/api/egress-proxies", ""); w.Code != 401 {
		t.Fatalf("test endpoint must be protected: %d", w.Code)
	}
}

// directTransport proves the probe result mapping without Xray: it reaches the
// httptest target directly while keeping the profile's inbound port out of the
// path.
func directTransport(store.EgressProxy) (http.RoundTripper, error) {
	return http.DefaultTransport, nil
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

type timeoutError struct{}

func (timeoutError) Error() string   { return "i/o timeout" }
func (timeoutError) Timeout() bool   { return true }
func (timeoutError) Temporary() bool { return true }

func TestCheckCoreEgressNetwork(t *testing.T) {
	ctx := context.Background()
	if err := checkCoreEgressNetwork(ctx, "token_ne_edge,token_ne_core_control", "unix:///nonexistent.sock"); err == nil || !strings.Contains(err.Error(), "CORE_NETWORKS") {
		t.Fatalf("network absent from CORE_NETWORKS: %v", err)
	}
	// CORE_NETWORKS lists it, but no Docker socket is reachable: the running
	// container check cannot be proven, so enabling must be refused.
	if err := checkCoreEgressNetwork(ctx, "token_ne_edge,token_ne_egress", "unix:///nonexistent.sock"); err == nil {
		t.Fatal("unreachable Docker must not pass the container network check")
	}
	if err := checkCoreEgressNetwork(ctx, "token_ne_edge,token_ne_egress", "ftp://socket"); err == nil {
		t.Fatal("unsupported Docker host must not pass")
	}
}

func TestRunningCoreNetworksTCPUsesConfiguredHost(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/containers/json" || r.URL.Query().Get("all") != "true" {
			t.Errorf("unexpected request: %s?%s", r.URL.Path, r.URL.RawQuery)
		}
		_, _ = w.Write([]byte(`[{"State":"running","NetworkSettings":{"Networks":{"token_ne_edge":{},"token_ne_egress":{}}}},{"State":"exited","NetworkSettings":{"Networks":{}}}]`))
	}))
	defer srv.Close()
	running, err := runningCoreNetworks(context.Background(), "tcp://"+strings.TrimPrefix(srv.URL, "http://"))
	if err != nil {
		t.Fatal(err)
	}
	if len(running) != 1 || !running[0]["token_ne_edge"] || !running[0]["token_ne_egress"] {
		t.Fatalf("running networks: %v", running)
	}
}

// The probe dials the Xray singleton by its Compose service name. A loopback
// default would silently never leave the API container, so /test would always
// fail in the deployment this repository ships.
func TestEgressProbeDialsTheSingletonNotLoopback(t *testing.T) {
	t.Setenv(egressProxyHostEnv, "")
	e := newEgressHarness(t, EgressOptions{})
	if got := e.apiHost(); got != egressProxyHostDefault {
		t.Fatalf("default proxy host = %q, want %q", got, egressProxyHostDefault)
	}
	if egressProxyHostDefault == "127.0.0.1" || egressProxyHostDefault == "localhost" {
		t.Fatal("the default proxy host must be reachable from the API container, not loopback")
	}
	t.Setenv(egressProxyHostEnv, "xray.internal")
	if got := e.apiHost(); got != "xray.internal" {
		t.Fatalf("override proxy host = %q, want xray.internal", got)
	}
}

// The API and the Xray renderer share one storage shape. The reconciler decodes
// the stored transport/TLS objects with DisallowUnknownFields, so an option this
// layer accepts under a different name is not a cosmetic mismatch: the profile
// can never leave `degraded`, and its bound upstream has no candidate for as long
// as it exists. This pins the two decoders together.
func TestStoredEgressOptionsAreAcceptedByTheRenderer(t *testing.T) {
	cases := []struct {
		name string
		body string
	}{
		{"socks5 none", `{"name":"a","protocol":"socks5","server":"p.example","port":1080,"enabled":true,
			"transport":{"network":"tcp"},"tls":{"mode":"none"}}`},
		{"vmess ws tls", `{"name":"b","protocol":"vmess","server":"p.example","port":443,"enabled":true,
			"transport":{"network":"ws","host":"p.example","path":"/ray"},"tls":{"mode":"tls","server_name":"p.example","alpn":["h2"],"fingerprint":"chrome"}}`},
		{"vless grpc reality", `{"name":"c","protocol":"vless","server":"p.example","port":443,"enabled":true,
			"transport":{"network":"grpc","service_name":"svc"},"tls":{"mode":"reality","server_name":"p.example","public_key":"` + base64.RawURLEncoding.EncodeToString(make([]byte, 32)) + `","short_id":"ab12","spider_x":"/"}}`},
		{"trojan httpupgrade", `{"name":"d","protocol":"trojan","server":"p.example","port":443,"enabled":true,
			"transport":{"network":"httpupgrade","host":"p.example","path":"/u"},"tls":{"mode":"tls"}}`},
		{"vless xhttp packet-up", `{"name":"e","protocol":"vless","server":"p.example","port":443,"enabled":true,
			"transport":{"network":"xhttp","host":"p.example","path":"/x","mode":"packet-up",
				"extra":{"uplinkHTTPMethod":"GET","xmux":{"maxConnections":"2-4"}}},
			"tls":{"mode":"tls","server_name":"p.example"}}`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			e := newEgressHarness(t, EgressOptions{})
			w := request(e.h, e.cfg, e.cookie, "POST", "/api/egress-proxies", tc.body)
			if w.Code != 201 {
				t.Fatalf("create: %d %s", w.Code, w.Body.String())
			}
			id := e.repo.order[0]
			stored, ok := e.repo.proxies[id]
			if !ok {
				t.Fatal("profile was not stored")
			}
			// Render is the real consumer; anything it rejects is a profile that
			// could never be reconciled.
			_, err := xray.Render(xray.Desired{
				Profile: xray.Profile{ID: stored.ID, Protocol: xray.Protocol(stored.Protocol), Server: stored.Server,
					Port: stored.Port, Transport: stored.Transport, TLS: stored.TLS, InboundPort: stored.InboundPort, Enabled: true},
				Credentials: credentialsFor(t, stored.Protocol),
			})
			if err != nil {
				t.Fatalf("the renderer rejects what the API stored: %v", err)
			}
		})
	}
}

func credentialsFor(t *testing.T, protocol string) xray.Credentials {
	t.Helper()
	switch protocol {
	case "http", "socks5":
		return xray.Credentials{Username: "u", Password: "p"}
	case "shadowsocks":
		return xray.Credentials{Cipher: "aes-256-gcm", Password: "p"}
	case "vmess", "vless":
		return xray.Credentials{UUID: "11111111-1111-4111-8111-111111111111", Flow: ""}
	case "trojan":
		return xray.Credentials{Password: "p"}
	}
	t.Fatalf("unknown protocol %q", protocol)
	return xray.Credentials{}
}

func TestUpstreamTransportFailsClosedForRetiredProfile(t *testing.T) {
	e := newEgressHarness(t, EgressOptions{})
	if w := request(e.h, e.cfg, e.cookie, "POST", "/api/egress-proxies", egressBody("")); w.Code != 201 {
		t.Fatalf("create: %d %s", w.Code, w.Body.String())
	}
	id := e.repo.order[0]
	if w := request(e.h, e.cfg, e.cookie, "DELETE", "/api/egress-proxies/"+id, ""); w.Code != 204 {
		t.Fatalf("retire: %d %s", w.Code, w.Body.String())
	}
	a := newAPI(e.cfg, e.repo)
	if _, _, err := a.upstreamTransport(context.Background(), store.Upstream{ID: uuid.NewString(), EgressProxyIDs: []string{id}}, false); !errors.Is(err, errEgressUnavailable) {
		t.Fatalf("retired binding transport = %v, want errEgressUnavailable", err)
	}
}

func TestUpstreamTransportPicksFirstUsableMemberByStableID(t *testing.T) {
	e := newEgressHarness(t, EgressOptions{})
	low, high := "0193f0c2-7b1a-7c3e-9f00-0000000000a1", "0193f0c2-7b1a-7c3e-9f00-0000000000a2"
	e.repo.proxies[high] = store.EgressProxy{ID: high, Name: "high", Enabled: true, Effective: true, RuntimeState: "ready", InboundPort: 15002}
	e.repo.proxies[low] = store.EgressProxy{ID: low, Name: "low", Enabled: true, Effective: true, RuntimeState: "ready", InboundPort: 15001}
	a := newAPI(e.cfg, e.repo)
	// 数组逆序给出成员：仍按稳定 ID 取最小的可用成员，数组顺序不是优先级。
	_, member, err := a.upstreamTransport(context.Background(), store.Upstream{ID: uuid.NewString(), EgressProxyIDs: []string{high, low}}, false)
	if err != nil || member != low {
		t.Fatalf("member = %q err = %v, want %q", member, err, low)
	}
	// 最小成员不可用时退到下一个可用成员。
	lowProxy := e.repo.proxies[low]
	lowProxy.Effective = false
	e.repo.proxies[low] = lowProxy
	_, member, err = a.upstreamTransport(context.Background(), store.Upstream{ID: uuid.NewString(), EgressProxyIDs: []string{high, low}}, false)
	if err != nil || member != high {
		t.Fatalf("fallback member = %q err = %v, want %q", member, err, high)
	}
}
