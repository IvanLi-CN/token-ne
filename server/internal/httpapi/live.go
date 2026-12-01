package httpapi

import (
	"net/http"
)

// LiveRegistrar mounts the authenticated SSE channel. It uses the same session
// middleware as every other management route and additionally rejects a
// cross-origin EventSource, because the stream is a credentialed GET and the
// generic write-origin check never sees it.
func LiveRegistrar(hub http.Handler) RouteRegistrar {
	return func(m *http.ServeMux) {
		m.HandleFunc("GET /api/events", ProtectRoute(func(w http.ResponseWriter, r *http.Request) {
			a, ok := r.Context().Value(apiContextKey{}).(*API)
			if !ok {
				http.NotFound(w, r)
				return
			}
			if origin := r.Header.Get("Origin"); origin != "" && origin != a.cfg.PublicOrigin {
				fail(w, r, 403, "forbidden", "same-origin request required", nil)
				return
			}
			hub.ServeHTTP(w, r)
		}))
	}
}
