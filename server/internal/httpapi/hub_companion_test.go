package httpapi

import (
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/IvanLi-CN/token-ne/server/internal/version"
)

func TestHubCompanionScriptUsesInstanceOriginAndVersion(t *testing.T) {
	h, _, cfg, _ := testAPI(t)
	previous := version.Version
	version.Version = "9.9.9"
	t.Cleanup(func() { version.Version = previous })

	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest("GET", "/hub-companion.user.js", nil))
	if w.Code != 200 {
		t.Fatalf("status = %d %s", w.Code, w.Body.String())
	}
	if got := w.Header().Get("Content-Type"); !strings.HasPrefix(got, "text/javascript") {
		t.Fatalf("content type = %q", got)
	}
	body := w.Body.String()
	if !strings.Contains(body, "@version      9.9.9") {
		t.Fatalf("version not substituted: %s", body)
	}
	if !strings.Contains(body, "@connect      "+strings.TrimPrefix(cfg.PublicOrigin, "https://")) {
		t.Fatalf("connect host not substituted: %s", body)
	}
	if !strings.Contains(body, cfg.PublicOrigin+"/hub-companion.user.js") {
		t.Fatalf("download URL not substituted: %s", body)
	}
	if strings.Contains(body, "token-ne.invalid") || strings.Contains(body, "0.0.0-placeholder") {
		t.Fatalf("placeholder leaked: %s", body)
	}
}
