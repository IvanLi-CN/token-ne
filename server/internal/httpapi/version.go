package httpapi

import (
	"net/http"

	"github.com/IvanLi-CN/token-ne/server/internal/version"
)

// runtimeVersion is the GET /api/version payload. Product feature state is an
// authenticated concern and is served by GET /api/features, not here.
type runtimeVersion struct {
	Version string `json:"version"`
	Commit  string `json:"commit"`
	BuiltAt string `json:"built_at"`
}

func (a *API) version(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, runtimeVersion{
		Version: version.Version,
		Commit:  version.Commit,
		BuiltAt: version.BuiltAt,
	})
}
