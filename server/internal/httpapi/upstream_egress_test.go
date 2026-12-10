package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/config"
	"github.com/IvanLi-CN/token-ne/server/internal/store"
	"github.com/google/uuid"
)

func upstreamEgressTestAPI(t *testing.T, allowPrivate bool) (http.Handler, *fakeRepo, config.Config, *http.Cookie) {
	t.Helper()
	cfg := config.Config{
		PublicOrigin: "https://admin.example", SessionSecret: strings.Repeat("s", 32),
		MasterKey: make([]byte, 32), AllowPrivateUpstreams: allowPrivate,
		LocalLoginEnabled: true, SessionTTLHours: 720,
		OIDCScopes: []string{"openid", "profile", "email"}, StreamUsageInjection: true,
	}
	h, f, cookie := testAPIWithConfig(t, cfg)
	return h, f, cfg, cookie
}

func TestUpstreamEgressSettingsSourceAndAudit(t *testing.T) {
	h, f, cfg, cookie := upstreamEgressTestAPI(t, false)
	w := request(h, cfg, cookie, "GET", "/api/settings/upstream-egress", "")
	if w.Code != 200 {
		t.Fatalf("get upstream egress: %d %s", w.Code, w.Body.String())
	}
	contract(t, "/api/settings/upstream-egress", "GET", w)
	if !strings.Contains(w.Body.String(), `"allow_insecure_upstreams":false`) || !strings.Contains(w.Body.String(), `"default"`) {
		t.Fatalf("initial upstream egress: %s", w.Body.String())
	}
	w = request(h, cfg, cookie, "PUT", "/api/settings/upstream-egress", `{"allow_insecure_upstreams":true}`)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"allow_insecure_upstreams":true`) || !strings.Contains(w.Body.String(), `"database"`) {
		t.Fatalf("save upstream egress: %d %s", w.Code, w.Body.String())
	}
	contract(t, "/api/settings/upstream-egress", "PUT", w)
	if f.upstreamEgress == nil || !*f.upstreamEgress {
		t.Fatalf("stored upstream egress = %v", f.upstreamEgress)
	}
	recorded := false
	for _, a := range f.audits {
		if a.Action == "settings.upstream_egress.update" {
			recorded = true
		}
	}
	if !recorded {
		t.Fatal("upstream egress update was not audited")
	}
	w = request(h, cfg, cookie, "PUT", "/api/settings/upstream-egress", `{"allow_insecure_upstreams":false}`)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"allow_insecure_upstreams":false`) {
		t.Fatalf("disable upstream egress: %d %s", w.Code, w.Body.String())
	}
}

func TestUpstreamEgressEnvironmentPrecedence(t *testing.T) {
	h, _, cfg, cookie := upstreamEgressTestAPI(t, true)
	w := request(h, cfg, cookie, "GET", "/api/settings/upstream-egress", "")
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"allow_insecure_upstreams":true`) || !strings.Contains(w.Body.String(), `"environment"`) {
		t.Fatalf("environment upstream egress: %d %s", w.Code, w.Body.String())
	}
	w = request(h, cfg, cookie, "PUT", "/api/settings/upstream-egress", `{"allow_insecure_upstreams":false}`)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"database"`) {
		t.Fatalf("database override: %d %s", w.Code, w.Body.String())
	}
}

func TestUpstreamEgressRequiresFleetCapability(t *testing.T) {
	h, f, cfg, cookie := upstreamEgressTestAPI(t, false)
	f.coreFeatures = map[string]bool{store.FeatureUpstreamInsecureEgress: false}
	w := request(h, cfg, cookie, "PUT", "/api/settings/upstream-egress", `{"allow_insecure_upstreams":true}`)
	if w.Code != 409 || !strings.Contains(w.Body.String(), `"core_feature_unavailable"`) || !strings.Contains(w.Body.String(), store.FeatureUpstreamInsecureEgress) {
		t.Fatalf("capability gate: %d %s", w.Code, w.Body.String())
	}
	if f.upstreamEgress != nil {
		t.Fatal("rejected write persisted the override")
	}
}

func TestUpstreamEgressDisableRejectsActiveInsecureUpstreams(t *testing.T) {
	h, f, cfg, cookie := upstreamEgressTestAPI(t, true)
	allow := true
	f.upstreamEgress = &allow
	for _, tc := range []struct {
		name string
		url  string
	}{
		{name: "http", url: "http://192.168.1.20:8080"},
		{name: "private", url: "https://10.0.0.5"},
		{name: "loopback", url: "https://127.0.0.1"},
		{name: "metadata", url: "https://169.254.169.254"},
	} {
		f.upstreams["u1"] = store.Upstream{ID: "u1", Name: "LAN", BaseURL: tc.url}
		w := request(h, cfg, cookie, "PUT", "/api/settings/upstream-egress", `{"allow_insecure_upstreams":false}`)
		if w.Code != 409 || !strings.Contains(w.Body.String(), `"insecure_upstreams_present"`) || !strings.Contains(w.Body.String(), "upstreams.u1.base_url") || !strings.Contains(w.Body.String(), "LAN") {
			t.Fatalf("%s conflict: %d %s", tc.name, w.Code, w.Body.String())
		}
	}
	f.upstreams["u1"] = store.Upstream{ID: "u1", Name: "Public", BaseURL: "https://8.8.8.8"}
	w := request(h, cfg, cookie, "PUT", "/api/settings/upstream-egress", `{"allow_insecure_upstreams":false}`)
	if w.Code != 200 {
		t.Fatalf("strict-compatible upstream: %d %s", w.Code, w.Body.String())
	}
}

func TestUpstreamEgressReset(t *testing.T) {
	h, f, cfg, cookie := upstreamEgressTestAPI(t, false)
	w := request(h, cfg, cookie, "DELETE", "/api/settings/upstream-egress", "")
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"default"`) {
		t.Fatalf("reset without override: %d %s", w.Code, w.Body.String())
	}
	contract(t, "/api/settings/upstream-egress", "DELETE", w)
	allow := true
	f.upstreamEgress = &allow
	w = request(h, cfg, cookie, "DELETE", "/api/settings/upstream-egress", "")
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"default"`) || f.upstreamEgress != nil {
		t.Fatalf("reset override: %d %s stored=%v", w.Code, w.Body.String(), f.upstreamEgress)
	}
	recorded := false
	for _, a := range f.audits {
		if a.Action == "settings.upstream_egress.reset" {
			recorded = true
		}
	}
	if !recorded {
		t.Fatal("upstream egress reset was not audited")
	}
}

func TestUpstreamEgressResetDoesNotRequireCapability(t *testing.T) {
	h, f, cfg, cookie := upstreamEgressTestAPI(t, false)
	allow := true
	f.upstreamEgress = &allow
	f.coreFeatures = map[string]bool{store.FeatureUpstreamInsecureEgress: false}
	w := request(h, cfg, cookie, "DELETE", "/api/settings/upstream-egress", "")
	if w.Code != 200 || f.upstreamEgress != nil {
		t.Fatalf("reset with legacy fleet: %d %s", w.Code, w.Body.String())
	}
}

func TestUpstreamEgressResetWithRelaxedDeploymentSkipsConflictCheck(t *testing.T) {
	h, f, cfg, cookie := upstreamEgressTestAPI(t, true)
	allow := false
	f.upstreamEgress = &allow
	f.upstreams["u1"] = store.Upstream{ID: "u1", Name: "LAN", BaseURL: "http://192.168.1.20:8080"}
	w := request(h, cfg, cookie, "DELETE", "/api/settings/upstream-egress", "")
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"allow_insecure_upstreams":true`) || !strings.Contains(w.Body.String(), `"environment"`) || f.upstreamEgress != nil {
		t.Fatalf("relaxed reset: %d %s stored=%v", w.Code, w.Body.String(), f.upstreamEgress)
	}
}

func TestUpstreamEgressResetRejectsStrictConflict(t *testing.T) {
	h, f, cfg, cookie := upstreamEgressTestAPI(t, false)
	allow := true
	f.upstreamEgress = &allow
	f.upstreams["u1"] = store.Upstream{ID: "u1", Name: "LAN", BaseURL: "http://192.168.1.20:8080"}
	w := request(h, cfg, cookie, "DELETE", "/api/settings/upstream-egress", "")
	if w.Code != 409 || !strings.Contains(w.Body.String(), `"insecure_upstreams_present"`) || !strings.Contains(w.Body.String(), "upstreams.u1.base_url") {
		t.Fatalf("reset conflict: %d %s", w.Code, w.Body.String())
	}
	archived := time.Now()
	u := f.upstreams["u1"]
	u.ArchivedAt = &archived
	f.upstreams["u1"] = u
	w = request(h, cfg, cookie, "DELETE", "/api/settings/upstream-egress", "")
	if w.Code != 200 || f.upstreamEgress != nil {
		t.Fatalf("reset with archived conflict: %d %s", w.Code, w.Body.String())
	}
}

func TestUpstreamEgressResetAlreadyStrictSkipsConflict(t *testing.T) {
	h, f, cfg, cookie := upstreamEgressTestAPI(t, false)
	allow := false
	f.upstreamEgress = &allow
	f.upstreams["u1"] = store.Upstream{ID: "u1", Name: "LAN", BaseURL: "http://192.168.1.20:8080"}
	w := request(h, cfg, cookie, "DELETE", "/api/settings/upstream-egress", "")
	if w.Code != 200 || f.upstreamEgress != nil || !strings.Contains(w.Body.String(), `"default"`) {
		t.Fatalf("no-op reset: %d %s stored=%v", w.Code, w.Body.String(), f.upstreamEgress)
	}
}

func TestUpstreamEgressConflictCheckerResolvesHostnames(t *testing.T) {
	rows := []store.Upstream{{ID: "u1", Name: "LAN", BaseURL: "https://internal.example"}}
	lookup := func(context.Context, string) ([]net.IPAddr, error) {
		return []net.IPAddr{{IP: net.ParseIP("10.0.0.5")}}, nil
	}
	conflicts, err := upstreamEgressConflicts(context.Background(), rows, lookup)
	if err != nil || len(conflicts) != 1 || conflicts[0].Reason != "resolves to a non-public address" {
		t.Fatalf("private resolution: %v %+v", err, conflicts)
	}
	lookup = func(context.Context, string) ([]net.IPAddr, error) {
		return nil, errors.New("dns unavailable")
	}
	conflicts, err = upstreamEgressConflicts(context.Background(), rows, lookup)
	if err != nil || len(conflicts) != 0 {
		t.Fatalf("unresolvable hostname: %v %+v", err, conflicts)
	}
	lookup = func(context.Context, string) ([]net.IPAddr, error) {
		return []net.IPAddr{{IP: net.ParseIP("8.8.8.8")}}, nil
	}
	conflicts, err = upstreamEgressConflicts(context.Background(), rows, lookup)
	if err != nil || len(conflicts) != 0 {
		t.Fatalf("public resolution: %v %+v", err, conflicts)
	}
}

func TestUpstreamEgressHandlerUsesDatabasePolicy(t *testing.T) {
	body := `{"name":"lan","kind":"api_key","base_url":"http://127.0.0.1:11434","auth_style":"bearer","api_key":"sk-test","enabled":true,"models":[]}`
	h, f, cfg, cookie := upstreamEgressTestAPI(t, false)
	allow := true
	f.upstreamEgress = &allow
	w := request(h, cfg, cookie, "POST", "/api/upstreams", body)
	if w.Code != http.StatusCreated {
		t.Fatalf("database override create: %d %s", w.Code, w.Body.String())
	}
	var created store.Upstream
	if err := json.Unmarshal(w.Body.Bytes(), &created); err != nil || created.ID == "" {
		t.Fatalf("created upstream: %v %s", err, w.Body.String())
	}
	deny := false
	f.upstreamEgress = &deny
	w = request(h, cfg, cookie, "POST", "/api/upstreams/"+created.ID+"/test", "")
	if w.Code != http.StatusUnprocessableEntity || !strings.Contains(w.Body.String(), "base_url") {
		t.Fatalf("database strict connection test: %d %s", w.Code, w.Body.String())
	}
	w = request(h, cfg, cookie, "POST", "/api/upstreams/models/fetch", `{"base_url":"http://127.0.0.1:1","auth_style":"bearer","api_key":"sk-test"}`)
	if w.Code != http.StatusUnprocessableEntity {
		t.Fatalf("database strict model preview: %d %s", w.Code, w.Body.String())
	}

	h, _, cfg, cookie = upstreamEgressTestAPI(t, true)
	w = request(h, cfg, cookie, "POST", "/api/upstreams/models/fetch", `{"base_url":"http://127.0.0.1:1","auth_style":"bearer","api_key":"sk-test"}`)
	if w.Code == http.StatusUnprocessableEntity {
		t.Fatalf("environment relaxed model preview was rejected: %d %s", w.Code, w.Body.String())
	}
}

func TestUpstreamSaveMapsEgressConflict(t *testing.T) {
	h, f, cfg, cookie := upstreamEgressTestAPI(t, false)
	f.saveErr = &store.UpstreamEgressConflictError{Path: "base_url", Reason: "must use https"}
	w := request(h, cfg, cookie, "POST", "/api/upstreams", `{"name":"race","kind":"api_key","base_url":"https://8.8.8.8","auth_style":"bearer","api_key":"sk-test","enabled":true,"models":[]}`)
	if w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), "insecure_upstreams_present") || !strings.Contains(w.Body.String(), "base_url") {
		t.Fatalf("save egress conflict: %d %s", w.Code, w.Body.String())
	}
}

func TestRestoreUpstreamMapsEgressConflict(t *testing.T) {
	h, f, cfg, cookie := upstreamEgressTestAPI(t, false)
	id := uuid.NewString()
	archived := time.Now()
	f.upstreams[id] = store.Upstream{
		ID: id, Name: "race", Kind: "api_key", BaseURL: "https://8.8.8.8",
		AuthStyle: "bearer", Enabled: true, Connect: 10000, FirstByte: 90000, Idle: 300000,
		ImageMaxAttempts: 1, ArchivedAt: &archived,
	}
	f.restoreErr = &store.UpstreamEgressConflictError{Path: "base_url", Reason: "must use https"}
	w := request(h, cfg, cookie, "POST", "/api/upstreams/"+id+"/restore", "")
	if w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), "insecure_upstreams_present") || !strings.Contains(w.Body.String(), "base_url") {
		t.Fatalf("restore egress conflict: %d %s", w.Code, w.Body.String())
	}
}

func TestInsecureUpstreamValidation(t *testing.T) {
	u := store.Upstream{Name: "u", Kind: "api_key", BaseURL: "http://192.168.1.10:8080", AuthStyle: "bearer", Connect: 10000, FirstByte: 90000, Idle: 300000, ImageMaxAttempts: 1, Models: []store.Capability{{UpstreamModelID: "model", ModelID: "model"}}}
	if len(ValidateUpstream(u, false)) == 0 {
		t.Fatal("http upstream accepted under the strict policy")
	}
	if len(ValidateUpstream(u, true)) != 0 {
		t.Fatal("private http upstream rejected under the relaxed policy")
	}
	for _, allowed := range []string{
		"http://127.0.0.1:11434",
		"http://[fd00::1]:8080",
		"http://host.docker.internal:8080",
		"http://gateway.local:8080",
		"https://192.168.1.10",
	} {
		u.BaseURL = allowed
		if len(ValidateUpstream(u, true)) != 0 {
			t.Errorf("relaxed policy rejected %s", allowed)
		}
	}
	for _, blocked := range []string{
		"http://169.254.169.254",
		"http://[fe80::1]",
		"http://[fe80::1%25eth0]:11434",
		"http://[::ffff:169.254.169.254]",
		"http://100.100.100.200",
		"http://metadata.google.internal",
		"http://0.0.0.0",
		"http://255.255.255.255",
	} {
		u.BaseURL = blocked
		if len(ValidateUpstream(u, true)) == 0 {
			t.Errorf("relaxed policy accepted %s", blocked)
		}
	}
}

func TestAllowedUpstreamAddress(t *testing.T) {
	for _, tc := range []struct {
		ip      string
		relaxed bool
		want    bool
	}{
		{"192.168.1.10", true, true},
		{"127.0.0.1", true, true},
		{"fd00::1", true, true},
		{"169.254.169.254", true, false},
		{"fe80::1", true, false},
		{"100.100.100.200", true, false},
		{"192.168.1.10", false, false},
		{"8.8.8.8", false, true},
	} {
		if got := allowedUpstreamAddress(net.ParseIP(tc.ip), tc.relaxed); got != tc.want {
			t.Errorf("allowedUpstreamAddress(%s, %v) = %v, want %v", tc.ip, tc.relaxed, got, tc.want)
		}
	}
}

func TestRestoreUpstreamRejectsRelaxedDenyList(t *testing.T) {
	h, f, cfg, cookie := upstreamEgressTestAPI(t, true)
	id := uuid.NewString()
	archived := time.Now()
	f.upstreams[id] = store.Upstream{
		ID: id, Name: "metadata", Kind: "api_key", BaseURL: "http://169.254.169.254",
		AuthStyle: "bearer", Enabled: true, Connect: 10000, FirstByte: 90000, Idle: 300000,
		ImageMaxAttempts: 1, ArchivedAt: &archived,
	}
	w := request(h, cfg, cookie, "POST", "/api/upstreams/"+id+"/restore", "")
	if w.Code != http.StatusUnprocessableEntity || !strings.Contains(w.Body.String(), "base_url") {
		t.Fatalf("relaxed restore deny-list: %d %s", w.Code, w.Body.String())
	}
}

func TestUpstreamEgressEnableSkipsConflictScan(t *testing.T) {
	h, f, cfg, cookie := upstreamEgressTestAPI(t, false)
	f.upstreams["u1"] = store.Upstream{ID: "u1", Name: "LAN", BaseURL: "http://192.168.1.20:8080"}
	w := request(h, cfg, cookie, "PUT", "/api/settings/upstream-egress", `{"allow_insecure_upstreams":true}`)
	if w.Code != 200 || f.upstreamEgress == nil || !*f.upstreamEgress {
		t.Fatalf("enable with insecure upstream: %d %s stored=%v", w.Code, w.Body.String(), f.upstreamEgress)
	}
}
