package cores

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/IvanLi-CN/token-ne/server/internal/store"
)

func TestSnapshotFeaturesRequireCompatibilityCapabilities(t *testing.T) {
	body := []byte(`{"config_schema_version":3,"features":{},"upstreams":[{"id":"u1","compatibility":{"request_headers":{"X-Title":"token-ne"}}}]}`)
	features, err := SnapshotFeatures(body)
	if err != nil {
		t.Fatal(err)
	}
	if len(features) != 1 || features[0] != store.FeatureUpstreamRequestHeaders {
		t.Fatalf("features = %v", features)
	}
}

func TestValidateCompatibilityRequiresFeature(t *testing.T) {
	envelope := snapshotEnvelope{
		Features: map[string]json.RawMessage{},
		Upstreams: []map[string]json.RawMessage{{
			"compatibility": json.RawMessage(`{"session_header":{"name":"x-opencode-session","source":"affinity"}}`),
		}},
	}
	err := validateCompatibility(envelope)
	if err == nil || !strings.Contains(err.Error(), store.FeatureUpstreamSessionHeader) {
		t.Fatalf("missing feature not rejected: %v", err)
	}
	envelope.Features[store.FeatureUpstreamSessionHeader] = json.RawMessage("true")
	if err := validateCompatibility(envelope); err != nil {
		t.Fatalf("declared feature rejected: %v", err)
	}
}

func TestCompatibilitySectionFiltersByDeclaredFeature(t *testing.T) {
	compat := json.RawMessage(`{"request_headers":{"X-Title":"token-ne"}}`)
	newBody := func() configBody {
		return configBody{
			Features:     map[string]bool{},
			Upstreams:    []boundUpstream{{upstream: upstream{ID: "u1", Compatibility: compat}}},
			Capabilities: json.RawMessage(`[{"upstream_id":"u1","upstream_model_id":"m","model_id":"m","enabled":true}]`),
		}
	}
	// A core without the capability must not receive the upstream or its
	// relations; the feature flag is removed as well.
	body := newBody()
	db := &fakeDB{row: func(string, []any) fakeRow { return fakeRow{values: []any{[]byte(`[]`)}} }}
	s := &Snapshots{}
	if err := s.compatibilitySection(context.Background(), &fakeTx{db: db}, "i", &body); err != nil {
		t.Fatal(err)
	}
	if len(body.Upstreams) != 0 || string(body.Capabilities) != "[]" || body.Features[store.FeatureUpstreamRequestHeaders] {
		t.Fatalf("unsupported upstream survived: %+v", body)
	}

	// A declaring core keeps it and the snapshot declares the capability.
	body = newBody()
	db = &fakeDB{row: func(string, []any) fakeRow {
		return fakeRow{values: []any{[]byte(`["upstream_request_headers"]`)}}
	}}
	if err := s.compatibilitySection(context.Background(), &fakeTx{db: db}, "i", &body); err != nil {
		t.Fatal(err)
	}
	if len(body.Upstreams) != 1 || !body.Features[store.FeatureUpstreamRequestHeaders] {
		t.Fatalf("declared upstream removed: %+v", body)
	}
}
