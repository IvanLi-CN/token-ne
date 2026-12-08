package httpapi

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
)

func decodeResponse(t *testing.T, body string) map[string]any {
	t.Helper()
	var out map[string]any
	if err := json.Unmarshal([]byte(body), &out); err != nil {
		t.Fatalf("response is not JSON: %v %s", err, body)
	}
	return out
}

func assertValidationPath(t *testing.T, body string, status int, path string) {
	t.Helper()
	out := decodeResponse(t, body)
	errObj, _ := out["error"].(map[string]any)
	if errObj["code"] != "validation_failed" {
		t.Fatalf("code = %v, want validation_failed: %s", errObj["code"], body)
	}
	details, _ := errObj["details"].([]any)
	if len(details) != 1 {
		t.Fatalf("details = %v: %s", errObj["details"], body)
	}
	detail, _ := details[0].(map[string]any)
	if detail["path"] != path {
		t.Fatalf("path = %v, want %s: %s", detail["path"], path, body)
	}
	if status != 422 {
		t.Fatalf("status = %d, want 422", status)
	}
}

// The global compression defaults are part of the data-plane settings contract:
// GET reports the effective values, a PUT validates the closed vocabulary with
// a field path, and a successful change is audited.
func TestDataPlaneCompressionSettings(t *testing.T) {
	h, repo, cfg, cookie := testAPI(t)
	get := func() map[string]any {
		w := request(h, cfg, cookie, "GET", "/api/data-plane-settings", "")
		if w.Code != 200 {
			t.Fatalf("GET settings: %d %s", w.Code, w.Body.String())
		}
		return decodeResponse(t, w.Body.String())
	}
	body := get()
	if body["stream_usage_injection"] != true ||
		body["default_request_compression_algorithm"] != "identity" ||
		body["default_request_compression_level"] != "balanced" {
		t.Fatalf("defaults = %v", body)
	}

	for _, tc := range []struct {
		name string
		body string
		path string
	}{
		{"unknown algorithm", `{"stream_usage_injection":true,"default_request_compression_algorithm":"lz4"}`, "default_request_compression_algorithm"},
		{"unknown level", `{"stream_usage_injection":true,"default_request_compression_level":"max"}`, "default_request_compression_level"},
		{"null level", `{"stream_usage_injection":true,"default_request_compression_level":null}`, "default_request_compression_level"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := request(h, cfg, cookie, "PUT", "/api/data-plane-settings", tc.body)
			assertValidationPath(t, w.Body.String(), w.Code, tc.path)
			if repo.compression != nil {
				t.Fatalf("rejected update persisted: %+v", repo.compression)
			}
		})
	}

	w := request(h, cfg, cookie, "PUT", "/api/data-plane-settings",
		`{"stream_usage_injection":true,"default_request_compression_algorithm":"zstd","default_request_compression_level":"best"}`)
	if w.Code != 200 {
		t.Fatalf("valid update: %d %s", w.Code, w.Body.String())
	}
	updated := decodeResponse(t, w.Body.String())
	if updated["default_request_compression_algorithm"] != "zstd" || updated["default_request_compression_level"] != "best" {
		t.Fatalf("applied values = %v", updated)
	}
	if repo.compression == nil || repo.compression.Algorithm != "zstd" || repo.compression.Level != "best" {
		t.Fatalf("stored defaults = %+v", repo.compression)
	}
	last := repo.audits[len(repo.audits)-1]
	if last.Action != "settings.data_plane.update" || !strings.Contains(string(last.Payload), `"default_request_compression_algorithm":"zstd"`) {
		t.Fatalf("compression change not audited: %+v", last)
	}
	// A caller that only changes the stream switch keeps the stored defaults.
	w = request(h, cfg, cookie, "PUT", "/api/data-plane-settings",
		`{"stream_usage_injection":true,"default_request_compression_level":"fast"}`)
	if w.Code != 200 {
		t.Fatalf("single-field update: %d %s", w.Code, w.Body.String())
	}
	partial := decodeResponse(t, w.Body.String())
	if partial["default_request_compression_algorithm"] != "zstd" || partial["default_request_compression_level"] != "fast" {
		t.Fatalf("single-field response = %v", partial)
	}
	if repo.compression == nil || repo.compression.Algorithm != "zstd" || repo.compression.Level != "fast" {
		t.Fatalf("single-field stored defaults = %+v", repo.compression)
	}
	if w := request(h, cfg, cookie, "PUT", "/api/data-plane-settings", `{"stream_usage_injection":false}`); w.Code != 200 {
		t.Fatalf("switch-only update: %d %s", w.Code, w.Body.String())
	}
	switchView := decodeResponse(t, w.Body.String())
	if switchView["default_request_compression_algorithm"] != "zstd" || switchView["default_request_compression_level"] != "fast" {
		t.Fatalf("switch-only response rewrote compression: %v", switchView)
	}
	if repo.compression.Algorithm != "zstd" || repo.compression.Level != "fast" {
		t.Fatalf("switch-only update rewrote compression: %+v", repo.compression)
	}
}

func upstreamPayload(name string, algorithm any) string {
	return fmt.Sprintf(`{"name":%s,"kind":"api_key","base_url":"https://api.example.com","auth_style":"bearer","enabled":true,"api_key":"sk-test","models":[],"request_compression_algorithm":%s}`,
		jsonValue(name), jsonValue(algorithm))
}

func jsonValue(v any) string {
	raw, _ := json.Marshal(v)
	return string(raw)
}

// An unknown upstream enum is a field-level 422; a valid override is stored and
// returned verbatim. Update uses the same validation as create.
func TestUpstreamCompressionValidation(t *testing.T) {
	h, repo, cfg, cookie := testAPI(t)
	for _, tc := range []struct {
		name string
		body string
		path string
	}{
		{"unknown algorithm", upstreamPayload("compressed", "lz4"), "request_compression_algorithm"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := request(h, cfg, cookie, "POST", "/api/upstreams", tc.body)
			assertValidationPath(t, w.Body.String(), w.Code, tc.path)
		})
	}

	w := request(h, cfg, cookie, "POST", "/api/upstreams", upstreamPayload("compressed", "gzip"))
	if w.Code != 201 {
		t.Fatalf("valid create: %d %s", w.Code, w.Body.String())
	}
	view := decodeResponse(t, w.Body.String())
	if view["request_compression_algorithm"] != "gzip" {
		t.Fatalf("returned override = %v", view)
	}
	storedID, _ := view["id"].(string)
	stored, ok := repo.upstreams[storedID]
	if !ok {
		t.Fatalf("created upstream missing from store: %s", storedID)
	}
	if stored.RequestCompressionAlgorithm == nil || *stored.RequestCompressionAlgorithm != "gzip" {
		t.Fatalf("stored override = %+v", stored)
	}

	// null means inherit and must survive the round trip.
	w = request(h, cfg, cookie, "POST", "/api/upstreams", upstreamPayload("inherit", nil))
	if w.Code != 201 {
		t.Fatalf("inherit create: %d %s", w.Code, w.Body.String())
	}
	inheritView := decodeResponse(t, w.Body.String())
	inheritID, _ := inheritView["id"].(string)
	inherit, ok := repo.upstreams[inheritID]
	if !ok {
		t.Fatalf("inherited upstream missing from store: %s", inheritID)
	}
	if inherit.RequestCompressionAlgorithm != nil {
		t.Fatalf("null override became a value: %+v", inherit)
	}

	invalidUpdate := `{"name":"compressed","kind":"api_key","base_url":"https://api.example.com","auth_style":"bearer","enabled":true,"models":[],"capabilities_revision":1,"image_max_attempts":1,"request_compression_algorithm":"lz4"}`
	w = request(h, cfg, cookie, "PUT", "/api/upstreams/"+stored.ID, invalidUpdate)
	assertValidationPath(t, w.Body.String(), w.Code, "request_compression_algorithm")

	update := strings.Replace(invalidUpdate, `"lz4"`, `"deflate"`, 1)
	w = request(h, cfg, cookie, "PUT", "/api/upstreams/"+stored.ID, update)
	if w.Code != 200 {
		t.Fatalf("valid update: %d %s", w.Code, w.Body.String())
	}
	if persisted := repo.upstreams[stored.ID]; persisted.RequestCompressionAlgorithm == nil || *persisted.RequestCompressionAlgorithm != "deflate" {
		t.Fatalf("update did not persist override: %+v", persisted)
	}
}
