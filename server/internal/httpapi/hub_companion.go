package httpapi

import (
	"net/http"
	"net/url"
	"strings"

	"github.com/IvanLi-CN/token-ne/server/internal/hubuserscript"
	"github.com/IvanLi-CN/token-ne/server/internal/version"
)

const (
	hubCompanionPath         = "/hub-companion.user.js"
	hubCompanionPlaceholder  = "https://token-ne.invalid"
	hubCompanionPlaceholderV = "0.0.0-placeholder"
)

func (a *API) hubCompanionScript(w http.ResponseWriter, r *http.Request) {
	origin, err := url.Parse(a.cfg.PublicOrigin)
	if err != nil || origin.Scheme == "" || origin.Host == "" {
		http.Error(w, "public origin is not configured", http.StatusInternalServerError)
		return
	}
	base := origin.Scheme + "://" + origin.Host
	script := strings.ReplaceAll(string(hubuserscript.Template), hubCompanionPlaceholder, base)
	script = strings.ReplaceAll(script, "token-ne.invalid", origin.Hostname())
	script = strings.ReplaceAll(script, hubCompanionPlaceholderV, version.Version)

	w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
	w.Header().Set("Content-Disposition", `inline; filename="hub-companion.user.js"`)
	w.Header().Set("Cache-Control", "no-cache")
	_, _ = w.Write([]byte(script))
}
