package cores

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/auth"
	"github.com/IvanLi-CN/token-ne/server/internal/store"
)

func TestAdmitDeniesWeightForCompatibilityGatedCore(t *testing.T) {
	status := validStatus()
	status.Features = append([]string{}, coreFeaturesOnly...)
	now := time.Now()
	instance := instanceRow{ID: status.Instance, Version: status.Version, ContainerID: ptr("container"),
		State: "running", Weight: 100, Heartbeat: &now, Address: "core:8080"}
	r := Runtime{Pool: &fakeDB{}, Peer: &fakePeer{status: status},
		Config: fixedSnapshot{Snapshot{Revision: 1, Hash: status.Config.Hash, Schema: status.Config.Schema, CompatibilityGated: true}}}
	pool, err := r.Admit(context.Background(), []instanceRow{instance})
	if len(pool) != 0 || !errors.Is(err, ErrFeature) {
		t.Fatalf("compatibility-gated core admitted: pool=%+v err=%v", pool, err)
	}
}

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

func TestSnapshotFeaturesRequireRouteTrace(t *testing.T) {
	body := []byte(`{"features":{"route_trace":true}}`)
	features, err := SnapshotFeatures(body)
	if err != nil {
		t.Fatal(err)
	}
	if len(features) != 1 || features[0] != FeatureRouteTrace {
		t.Fatalf("features = %v", features)
	}
	if err := RequireSnapshotFeatures(coreFeaturesOnly, body); !errors.Is(err, ErrFeature) {
		t.Fatalf("missing route_trace capability not rejected: %v", err)
	}
	if err := RequireSnapshotFeatures(append(append([]string{}, coreFeaturesOnly...), FeatureRouteTrace), body); err != nil {
		t.Fatalf("declared route_trace capability rejected: %v", err)
	}
}

func TestValidateCompatibilityRequiresFeature(t *testing.T) {
	envelope := snapshotEnvelope{
		Features: map[string]json.RawMessage{},
		Upstreams: []map[string]json.RawMessage{{
			"compatibility": json.RawMessage(`{"session_header":{"name":"x-opencode-session","source":"affinity","hash":true}}`),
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
		upstreamID := "u1"
		return configBody{
			Features:     map[string]bool{},
			Upstreams:    []boundUpstream{{upstream: upstream{ID: "u1", Compatibility: compat}}},
			Capabilities: json.RawMessage(`[{"upstream_id":"u1","upstream_model_id":"m","model_id":"m","enabled":true}]`),
			ModelRoutes:  []routeRule{{ID: "r1", TargetModelID: "m", UpstreamID: &upstreamID}},
			UpstreamPolicies: []upstreamPolicy{{
				UpstreamID: "u1", DefaultAction: "allow",
			}},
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
	if len(body.Upstreams) != 0 || string(body.Capabilities) != "[]" || len(body.ModelRoutes) != 0 || len(body.UpstreamPolicies) != 0 || body.Features[store.FeatureUpstreamRequestHeaders] || !body.compatibilityGated {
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
	if len(body.Upstreams) != 1 || len(body.ModelRoutes) != 1 || len(body.UpstreamPolicies) != 1 || !body.Features[store.FeatureUpstreamRequestHeaders] || body.compatibilityGated {
		t.Fatalf("declared upstream removed: %+v", body)
	}
}

func TestDecryptUpstreamsOmitsEmptyCompatibility(t *testing.T) {
	master := make([]byte, 32)
	ciphertext, nonce, err := auth.Encrypt(master, "sk-test")
	if err != nil {
		t.Fatal(err)
	}
	s := &Snapshots{Master: master}
	upstreams, _, err := s.decryptUpstreams([]encryptedUpstream{{
		ID: "u1", Name: "u", BaseURL: "https://example.com", AuthStyle: "bearer", Enabled: true,
		Cipher: base64.StdEncoding.EncodeToString(ciphertext), Nonce: base64.StdEncoding.EncodeToString(nonce),
		Compatibility: json.RawMessage(`{}`),
	}}, 3)
	if err != nil {
		t.Fatal(err)
	}
	if len(upstreams) != 1 || len(upstreams[0].Compatibility) != 0 {
		t.Fatalf("empty compatibility survived: %+v", upstreams)
	}
}

func TestRenderSchemaOneStripsCompatibility(t *testing.T) {
	body := configBody{
		Features:     map[string]bool{store.FeatureUpstreamRequestHeaders: true},
		Models:       json.RawMessage(`[]`),
		Capabilities: json.RawMessage(`[]`),
		Upstreams:    []boundUpstream{{upstream: upstream{ID: "u1", Compatibility: json.RawMessage(`{}`)}}},
	}
	if err := renderSchemaOne(&body); err != nil {
		t.Fatal(err)
	}
	if len(body.Upstreams[0].Compatibility) != 0 || body.Features[store.FeatureUpstreamRequestHeaders] {
		t.Fatalf("schema-one body retained compatibility: %+v", body)
	}
}
