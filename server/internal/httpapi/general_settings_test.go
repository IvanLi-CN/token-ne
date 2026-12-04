package httpapi

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/IvanLi-CN/token-ne/server/internal/config"
)

func TestGeneralSettingsTimezone(t *testing.T) {
	h, f, cfg, cookie := testAPI(t)
	w := request(h, cfg, cookie, "GET", "/api/settings/general", "")
	if w.Code != 200 {
		t.Fatalf("get general settings: %d %s", w.Code, w.Body.String())
	}
	contract(t, "/api/settings/general", "GET", w)
	var view generalSettingsView
	if err := json.Unmarshal(w.Body.Bytes(), &view); err != nil {
		t.Fatal(err)
	}
	if view.Timezone != "UTC" || view.EffectiveSource["timezone"] != "default" {
		t.Fatalf("initial general settings: %s", w.Body.String())
	}
	w = request(h, cfg, cookie, "PUT", "/api/settings/general", `{"timezone":"Asia/Shanghai"}`)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"timezone":"Asia/Shanghai"`) || !strings.Contains(w.Body.String(), `"database"`) {
		t.Fatalf("save general settings: %d %s", w.Code, w.Body.String())
	}
	contract(t, "/api/settings/general", "PUT", w)
	if f.businessTimezone != "Asia/Shanghai" {
		t.Fatalf("stored timezone = %q", f.businessTimezone)
	}
	recorded := false
	for _, a := range f.audits {
		if a.Action == "settings.general.update" {
			recorded = true
		}
	}
	if !recorded {
		t.Fatal("general settings update was not audited")
	}
	w = request(h, cfg, cookie, "GET", "/api/settings/general", "")
	if !strings.Contains(w.Body.String(), `"Asia/Shanghai"`) {
		t.Fatalf("reloaded general settings: %s", w.Body.String())
	}
	w = request(h, cfg, cookie, "PUT", "/api/settings/general", `{"timezone":"Mars/Olympus"}`)
	if w.Code != 422 || !strings.Contains(w.Body.String(), `"timezone"`) {
		t.Fatalf("invalid timezone: %d %s", w.Code, w.Body.String())
	}
	w = request(h, cfg, cookie, "PUT", "/api/settings/general", `{}`)
	if w.Code != 422 {
		t.Fatalf("missing timezone: %d %s", w.Code, w.Body.String())
	}
}

func TestGeneralSettingsEnvironmentPrecedence(t *testing.T) {
	cfg := config.Config{
		PublicOrigin: "https://admin.example", SessionSecret: strings.Repeat("s", 32),
		MasterKey: make([]byte, 32), Timezone: "Europe/Berlin", TimezoneSet: true,
	}
	h, _, cookie := testAPIWithConfig(t, cfg)
	w := request(h, cfg, cookie, "GET", "/api/settings/general", "")
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"Europe/Berlin"`) || !strings.Contains(w.Body.String(), `"environment"`) {
		t.Fatalf("environment timezone: %d %s", w.Code, w.Body.String())
	}
	w = request(h, cfg, cookie, "PUT", "/api/settings/general", `{"timezone":"Asia/Shanghai"}`)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"database"`) {
		t.Fatalf("database override: %d %s", w.Code, w.Body.String())
	}
}
