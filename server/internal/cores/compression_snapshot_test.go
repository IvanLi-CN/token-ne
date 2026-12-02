package cores

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"strings"
	"testing"

	"github.com/IvanLi-CN/token-ne/server/internal/auth"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// compressionSnapshotDB serves one upstream whose stored overrides are given and
// one global-default row set. The declaration controls the capability gate.
func compressionSnapshotDB(declared []string, algorithm, level *string, defaults [][]any) *fakeDB {
	ciphertext, nonce, err := auth.Encrypt(make([]byte, 32), "sk-mock")
	if err != nil {
		panic(err)
	}
	stored := "null"
	if algorithm != nil {
		stored = `"` + *algorithm + `"`
	}
	storedLevel := "null"
	if level != nil {
		storedLevel = `"` + *level + `"`
	}
	entries := []byte(`[{"id":"` + routingUpstreamID + `","name":"mock","base_url":"https://mock.example.com","auth_style":"bearer","enabled":true,"connect_timeout_ms":10000,"first_byte_timeout_ms":90000,"idle_timeout_ms":300000,"request_compression_algorithm":` + stored + `,"request_compression_level":` + storedLevel + `,"cipher":"` +
		base64.StdEncoding.EncodeToString(ciphertext) + `","nonce":"` + base64.StdEncoding.EncodeToString(nonce) + `"}]`)
	db := &fakeDB{}
	db.row = func(q string, _ []any) fakeRow {
		switch {
		case strings.Contains(q, "core_config_generation"):
			return fakeRow{err: pgx.ErrNoRows}
		case strings.Contains(q, "config_schema_min"):
			return fakeRow{values: []any{2, 2, 1}}
		case strings.Contains(q, "jsonb_agg"):
			return fakeRow{values: []any{json.RawMessage(`[]`), json.RawMessage(`[]`), entries, json.RawMessage(`[]`)}}
		case strings.Contains(q, "control_status->'features'"):
			raw, _ := json.Marshal(declared)
			return fakeRow{values: []any{json.RawMessage(raw)}}
		}
		return fakeRow{err: pgx.ErrNoRows}
	}
	db.rows = func(q string, _ []any) [][]any {
		if strings.Contains(q, "#>> '{}'") {
			return defaults
		}
		return nil
	}
	return db
}

func buildCompressionSnapshot(t *testing.T, db *fakeDB) Snapshot {
	t.Helper()
	s := Snapshots{DB: db, Master: make([]byte, 32), Token: "token", BaseURL: "http://api:8080"}
	snapshot, err := s.Build(context.Background(), uuid.NewString(), false)
	if err != nil {
		t.Fatal(err)
	}
	return snapshot
}

type compressionBody struct {
	Features  map[string]json.RawMessage   `json:"features"`
	Upstreams []map[string]json.RawMessage `json:"upstreams"`
}

func decodeCompressionBody(t *testing.T, snapshot Snapshot) compressionBody {
	t.Helper()
	var body compressionBody
	if err := json.Unmarshal(snapshot.Body, &body); err != nil {
		t.Fatal(err)
	}
	return body
}

// A declaring core receives the feature flag and the resolved policy on every
// upstream; the override wins and the global default fills the other half. A
// non-declaring core receives neither, so it keeps the identity behaviour it
// was built with.
func TestSnapshotResolvesRequestCompressionPolicy(t *testing.T) {
	declaring := append(append([]string{}, coreFeaturesOnly...), FeatureHTTPCompression)
	for _, tc := range []struct {
		name     string
		declared []string
		override [2]*string
		defaults [][]any
		want     bool
		alg, lvl string
	}{
		{name: "defaults", declared: declaring, want: true, alg: "identity", lvl: "balanced"},
		{name: "both overridden", declared: declaring, override: [2]*string{ptr("gzip"), ptr("best")}, want: true, alg: "gzip", lvl: "best"},
		{name: "algorithm only", declared: declaring, override: [2]*string{ptr("zstd"), nil}, want: true, alg: "zstd", lvl: "balanced"},
		{name: "level only", declared: declaring, override: [2]*string{nil, ptr("fast")}, want: true, alg: "identity", lvl: "fast"},
		{
			name: "global defaults", declared: declaring,
			defaults: [][]any{{"default_request_compression_algorithm", "deflate"}, {"default_request_compression_level", "fast"}},
			want:     true, alg: "deflate", lvl: "fast",
		},
		{name: "non-declaring core", declared: coreFeaturesOnly, override: [2]*string{ptr("gzip"), ptr("best")}, want: false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			snapshot := buildCompressionSnapshot(t, compressionSnapshotDB(tc.declared, tc.override[0], tc.override[1], tc.defaults))
			body := decodeCompressionBody(t, snapshot)
			enabled, present := featureTrue(body.Features, FeatureHTTPCompression)
			if present != tc.want || enabled != tc.want {
				t.Fatalf("features.%s = %v (present %v), want %v", FeatureHTTPCompression, enabled, present, tc.want)
			}
			if len(body.Upstreams) != 1 {
				t.Fatalf("upstreams = %d", len(body.Upstreams))
			}
			algorithm, algorithmSet := body.Upstreams[0]["request_compression_algorithm"]
			level, levelSet := body.Upstreams[0]["request_compression_level"]
			if !tc.want {
				if algorithmSet || levelSet {
					t.Fatalf("non-declaring core received compression fields: %s %s", algorithm, level)
				}
				return
			}
			if string(algorithm) != `"`+tc.alg+`"` || string(level) != `"`+tc.lvl+`"` {
				t.Fatalf("resolved policy = %s/%s, want %s/%s", algorithm, level, tc.alg, tc.lvl)
			}
			if err := ValidateSnapshot(snapshot.Body); err != nil {
				t.Fatalf("publisher rejected its own body: %v", err)
			}
		})
	}
}

// The publisher must reject a snapshot the core would misread: an unknown
// vocabulary term, compression fields without the flag, or a half-resolved pair
// never reach a core.
func TestSnapshotCompressionValidation(t *testing.T) {
	for _, tc := range []struct {
		name string
		body string
		path string
	}{
		{
			name: "unknown algorithm",
			body: `{"config_schema_version":2,"features":{"http_compression":true},"upstreams":[{"id":"` + routingUpstreamID + `","request_compression_algorithm":"lz4","request_compression_level":"best"}]}`,
			path: "upstreams[0].request_compression_algorithm",
		},
		{
			name: "unknown level",
			body: `{"config_schema_version":2,"features":{"http_compression":true},"upstreams":[{"id":"` + routingUpstreamID + `","request_compression_algorithm":"gzip","request_compression_level":"max"}]}`,
			path: "upstreams[0].request_compression_level",
		},
		{
			name: "fields without the feature",
			body: `{"config_schema_version":2,"features":{},"upstreams":[{"id":"` + routingUpstreamID + `","request_compression_algorithm":"gzip","request_compression_level":"best"}]}`,
			path: "features.http_compression",
		},
		{
			name: "half resolved",
			body: `{"config_schema_version":2,"features":{"http_compression":true},"upstreams":[{"id":"` + routingUpstreamID + `","request_compression_algorithm":"gzip"}]}`,
			path: "upstreams[0].request_compression_algorithm",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			err := ValidateSnapshot([]byte(tc.body))
			if err == nil {
				t.Fatal("invalid compression snapshot accepted")
			}
			var details *SnapshotValidationError
			if !asValidationError(err, &details) || len(details.Details) != 1 || details.Details[0].Path != tc.path {
				t.Fatalf("rejection = %v, want path %s", err, tc.path)
			}
		})
	}

	// A body that carries compression fields must never reach a core that does
	// not declare the capability, even if the flag says otherwise.
	body := []byte(`{"features":{"http_compression":true},"upstreams":[{"request_compression_algorithm":"gzip","request_compression_level":"best"}]}`)
	if err := RequireSnapshotFeatures(coreFeaturesOnly, body); err == nil || !strings.Contains(err.Error(), FeatureHTTPCompression) {
		t.Fatalf("non-declaring core accepted compression fields: %v", err)
	}
	declaring := append(append([]string{}, coreFeaturesOnly...), FeatureHTTPCompression)
	if err := RequireSnapshotFeatures(declaring, body); err != nil {
		t.Fatalf("declaring core rejected: %v", err)
	}
}

func asValidationError(err error, dst **SnapshotValidationError) bool {
	if v, ok := err.(*SnapshotValidationError); ok {
		*dst = v
		return true
	}
	return false
}
