package httpapi

import (
	"net/http"

	"github.com/IvanLi-CN/token-ne/server/internal/upstreamproviders"
)

// listUpstreamProviders serves the control-plane preset catalog. It is read-only
// management data: no credential is present, and the Web editor only needs the
// versioned template fields.
func (a *API) listUpstreamProviders(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, 200, map[string]any{
		"version": upstreamproviders.CatalogVersion,
		"data":    upstreamproviders.Catalog(),
	})
}
