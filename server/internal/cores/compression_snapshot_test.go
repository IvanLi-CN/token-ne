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
func compressionSnapshotDB(declared []string, algorithm *string, defaults [][]any) *fakeDB {
	ciphertext, nonce, err := auth.Encrypt(make([]byte, 32), "sk-mock")
	if err != nil {
		panic(err)
	}
	stored := "null"
	if algorithm != nil {
		stored = `"` + *algorithm + `"`
	}
	entries := []byte(`[{"id":"` + routingUpstreamID + `","name":"mock","base_url":"https://mock.example.com","auth_style":"bearer","enabled":true,"connect_timeout_ms":10000,"first_byte_timeout_ms":90000,"idle_timeout_ms":300000,"request_compression_algorithm":` + stored + `,"cipher":"` +
		base64.StdEncoding.EncodeToString(ciphertext) + `","nonce":"` + base64.StdEncoding.EncodeToString(nonce) + `"}]`)
	return compressionSnapshotDBEntries(declared, entries, defaults)
}

func compressionSnapshotDBEntries(declared []string, entries []byte, defaults [][]any) *fakeDB {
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
	Features                map[string]json.RawMessage   `json:"features"`
	RequestCompressionLevel json.RawMessage              `json:"request_compression_level"`
	Upstreams               []map[string]json.RawMessage `json:"upstreams"`
}

func decodeCompressionBody(t *testing.T, snapshot Snapshot) compressionBody {
	t.Helper()
	var body compressionBody
	if err := json.Unmarshal(snapshot.Body, &body); err != nil {
		t.Fatal(err)
	}
	return body
}

// A declaring core receives the feature flag, the resolved algorithm on every
// upstream, and the single global level. A non-declaring core receives none of
// them, so it keeps the identity behaviour it was built with.
func TestSnapshotResolvesRequestCompressionPolicy(t *testing.T) {
	declaring := append(append([]string{}, coreFeaturesOnly...), FeatureHTTPCompression)
	for _, tc := range []struct {
		name     string
		declared []string
		override *string
		defaults [][]any
		want     bool
		alg, lvl string
	}{
		{name: "defaults", declared: declaring, want: true, alg: "identity", lvl: "balanced"},
		{name: "algorithm override", declared: declaring, override: ptr("zstd"), want: true, alg: "zstd", lvl: "balanced"},
		{
			name: "global defaults", declared: declaring,
			defaults: [][]any{{"default_request_compression_algorithm", "deflate"}, {"default_request_compression_level", "fast"}},
			want:     true, alg: "deflate", lvl: "fast",
		},
		{name: "non-declaring core", declared: coreFeaturesOnly, override: ptr("gzip"), want: false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			snapshot := buildCompressionSnapshot(t, compressionSnapshotDB(tc.declared, tc.override, tc.defaults))
			body := decodeCompressionBody(t, snapshot)
			validateSnapshotSchema(t, snapshot.Body)
			enabled, present := featureTrue(body.Features, FeatureHTTPCompression)
			if present != tc.want || enabled != tc.want {
				t.Fatalf("features.%s = %v (present %v), want %v", FeatureHTTPCompression, enabled, present, tc.want)
			}
			if len(body.Upstreams) != 1 {
				t.Fatalf("upstreams = %d", len(body.Upstreams))
			}
			algorithm, algorithmSet := body.Upstreams[0]["request_compression_algorithm"]
			if !tc.want {
				if algorithmSet || len(body.RequestCompressionLevel) > 0 {
					t.Fatalf("non-declaring core received compression fields: %s %s", algorithm, body.RequestCompressionLevel)
				}
				return
			}
			if string(algorithm) != `"`+tc.alg+`"` || string(body.RequestCompressionLevel) != `"`+tc.lvl+`"` {
				t.Fatalf("resolved policy = %s/%s, want %s/%s", algorithm, body.RequestCompressionLevel, tc.alg, tc.lvl)
			}
			if err := ValidateSnapshot(snapshot.Body); err != nil {
				t.Fatalf("publisher rejected its own body: %v", err)
			}
		})
	}
}

// The publisher must reject a snapshot the core would misread: an unknown
// vocabulary term or compression fields without the flag never reach a core.
func TestSnapshotCompressionValidation(t *testing.T) {
	for _, tc := range []struct {
		name string
		body string
		path string
	}{
		{
			name: "unknown algorithm",
			body: `{"config_schema_version":2,"features":{"http_compression":true},"request_compression_level":"best","upstreams":[{"id":"` + routingUpstreamID + `","request_compression_algorithm":"lz4"}]}`,
			path: "upstreams[0].request_compression_algorithm",
		},
		{
			name: "unknown level",
			body: `{"config_schema_version":2,"features":{"http_compression":true},"request_compression_level":"max","upstreams":[{"id":"` + routingUpstreamID + `","request_compression_algorithm":"gzip"}]}`,
			path: "request_compression_level",
		},
		{
			name: "fields without the feature",
			body: `{"config_schema_version":2,"features":{},"request_compression_level":"best","upstreams":[{"id":"` + routingUpstreamID + `","request_compression_algorithm":"gzip"}]}`,
			path: "features.http_compression",
		},
		{
			name: "level without the feature",
			body: `{"config_schema_version":2,"features":{},"request_compression_level":"best"}`,
			path: "features.http_compression",
		},
		{
			name: "null level",
			body: `{"config_schema_version":2,"features":{"http_compression":true},"request_compression_level":null}`,
			path: "request_compression_level",
		},
		{
			name: "null algorithm",
			body: `{"config_schema_version":2,"features":{"http_compression":true},"upstreams":[{"id":"` + routingUpstreamID + `","request_compression_algorithm":null}]}`,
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
	body := []byte(`{"features":{"http_compression":true},"request_compression_level":"best","upstreams":[{"request_compression_algorithm":"gzip"}]}`)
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

func TestSnapshotResolvesCompressionPerUpstream(t *testing.T) {
	ciphertext, nonce, err := auth.Encrypt(make([]byte, 32), "sk-mock")
	if err != nil {
		t.Fatal(err)
	}
	cipher := base64.StdEncoding.EncodeToString(ciphertext)
	nonceEncoded := base64.StdEncoding.EncodeToString(nonce)
	entries := []byte(`[
		{"id":"` + routingUpstreamID + `","name":"overridden","base_url":"https://mock.example.com","auth_style":"bearer","enabled":true,"connect_timeout_ms":10000,"first_byte_timeout_ms":90000,"idle_timeout_ms":300000,"request_compression_algorithm":"gzip","cipher":"` + cipher + `","nonce":"` + nonceEncoded + `"},
		{"id":"0193f0c2-7b1a-7c3e-9f00-000000000099","name":"inherited","base_url":"https://mock.example.com","auth_style":"bearer","enabled":true,"connect_timeout_ms":10000,"first_byte_timeout_ms":90000,"idle_timeout_ms":300000,"request_compression_algorithm":null,"cipher":"` + cipher + `","nonce":"` + nonceEncoded + `"}
	]`)
	declaring := append(append([]string{}, coreFeaturesOnly...), FeatureHTTPCompression)
	db := compressionSnapshotDBEntries(declaring, entries, [][]any{
		{"default_request_compression_algorithm", "deflate"},
		{"default_request_compression_level", "best"},
	})
	snapshot := buildCompressionSnapshot(t, db)
	body := decodeCompressionBody(t, snapshot)
	if len(body.Upstreams) != 2 {
		t.Fatalf("upstreams = %d", len(body.Upstreams))
	}
	if string(body.Upstreams[0]["request_compression_algorithm"]) != `"gzip"` {
		t.Fatalf("overridden algorithm = %s", body.Upstreams[0]["request_compression_algorithm"])
	}
	if string(body.Upstreams[1]["request_compression_algorithm"]) != `"deflate"` {
		t.Fatalf("inherited algorithm = %s", body.Upstreams[1]["request_compression_algorithm"])
	}
}
