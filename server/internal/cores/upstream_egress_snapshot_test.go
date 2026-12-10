package cores

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/santhosh-tekuri/jsonschema/v6"
)

func TestSnapshotPublishesUpstreamEgressOverride(t *testing.T) {
	declared := append(append([]string{}, coreFeaturesOnly...), FeatureUpstreamInsecureEgress)
	db := compressionSnapshotDB(declared, nil, nil)
	row := db.row
	db.row = func(q string, args []any) fakeRow {
		if strings.Contains(q, "allow_insecure_upstreams") {
			return fakeRow{values: []any{true}}
		}
		return row(q, args)
	}
	snapshot := buildCompressionSnapshot(t, db)
	validateSnapshotSchema(t, snapshot.Body)
	var body struct {
		Features       map[string]json.RawMessage `json:"features"`
		UpstreamEgress json.RawMessage            `json:"upstream_egress"`
	}
	if err := json.Unmarshal(snapshot.Body, &body); err != nil {
		t.Fatal(err)
	}
	if string(body.UpstreamEgress) != `{"allow_insecure":true}` {
		t.Fatalf("upstream_egress = %s", body.UpstreamEgress)
	}
	enabled, present := featureTrue(body.Features, FeatureUpstreamInsecureEgress)
	if !present || !enabled {
		t.Fatalf("features.%s = %v (present %v)", FeatureUpstreamInsecureEgress, enabled, present)
	}
	required, err := SnapshotFeatures(snapshot.Body)
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, feature := range required {
		if feature == FeatureUpstreamInsecureEgress {
			found = true
		}
	}
	if !found {
		t.Fatalf("required features = %v", required)
	}
	if err := RequireSnapshotFeatures(coreFeaturesOnly, snapshot.Body); err == nil || !strings.Contains(err.Error(), FeatureUpstreamInsecureEgress) {
		t.Fatalf("non-declaring core accepted the policy: %v", err)
	}
}

func TestSnapshotOmitsUpstreamEgressWithoutOverride(t *testing.T) {
	db := compressionSnapshotDB(append(append([]string{}, coreFeaturesOnly...), FeatureUpstreamInsecureEgress), nil, nil)
	snapshot, err := (&Snapshots{DB: db, Master: make([]byte, 32), Token: "token", BaseURL: "http://api:8080"}).Build(context.Background(), uuid.NewString(), false)
	if err != nil {
		t.Fatal(err)
	}
	var body map[string]json.RawMessage
	if err := json.Unmarshal(snapshot.Body, &body); err != nil {
		t.Fatal(err)
	}
	if _, present := body["upstream_egress"]; present {
		t.Fatal("snapshot carried an egress policy without a stored override")
	}
}

func TestSnapshotValidationRejectsPolicyWithoutCapability(t *testing.T) {
	err := ValidateSnapshot([]byte(`{"upstream_egress":{"allow_insecure":true},"features":{}}`))
	if err == nil || !strings.Contains(err.Error(), "features."+FeatureUpstreamInsecureEgress) {
		t.Fatalf("policy without capability: %v", err)
	}
	if err := ValidateSnapshot([]byte(`{"upstream_egress":{"allow_insecure":true},"features":{"upstream_insecure_egress":true}}`)); err != nil {
		t.Fatalf("valid policy rejected: %v", err)
	}
}

func TestSnapshotValidationRejectsNullPolicyValue(t *testing.T) {
	for _, body := range []string{
		`{"upstream_egress":null,"features":{"upstream_insecure_egress":true}}`,
		`{"upstream_egress":{"allow_insecure":null},"features":{"upstream_insecure_egress":true}}`,
	} {
		if err := ValidateSnapshot([]byte(body)); err == nil || !strings.Contains(err.Error(), "upstream_egress") {
			t.Fatalf("null policy accepted: %s -> %v", body, err)
		}
	}
}

func TestSnapshotValidationRejectsStrictPolicyWithInsecureUpstream(t *testing.T) {
	for _, base := range []string{
		"http://192.168.1.20:8080",
		"https://10.0.0.5",
		"https://169.254.169.254",
		"https://localhost",
	} {
		body := fmt.Sprintf(`{"upstream_egress":{"allow_insecure":false},"features":{"upstream_insecure_egress":true},"upstreams":[{"base_url":%q}]}`, base)
		if err := ValidateSnapshot([]byte(body)); err == nil || !strings.Contains(err.Error(), "upstreams[0].base_url") {
			t.Fatalf("strict policy accepted %s: %v", base, err)
		}
	}
	if err := ValidateSnapshot([]byte(`{"upstream_egress":{"allow_insecure":false},"features":{"upstream_insecure_egress":true},"upstreams":[{"base_url":"https://8.8.8.8"}]}`)); err != nil {
		t.Fatalf("strict policy rejected a public upstream: %v", err)
	}
	if err := ValidateSnapshot([]byte(`{"upstream_egress":{"allow_insecure":true},"features":{"upstream_insecure_egress":true},"upstreams":[{"base_url":"http://192.168.1.20:8080"}]}`)); err != nil {
		t.Fatalf("relaxed policy rejected an http upstream: %v", err)
	}
}

func TestConfigSchemaAllowsHttpUnderRelaxedPolicy(t *testing.T) {
	raw, err := os.ReadFile("../../../tests/e2e/fixtures/config.snapshot.phase2.json")
	if err != nil {
		t.Fatal(err)
	}
	var body map[string]any
	if err = json.Unmarshal(raw, &body); err != nil {
		t.Fatal(err)
	}
	body["upstream_egress"] = map[string]any{"allow_insecure": true}
	features, ok := body["features"].(map[string]any)
	if !ok {
		t.Fatal("fixture has no features object")
	}
	features[FeatureUpstreamInsecureEgress] = true
	upstreams, ok := body["upstreams"].([]any)
	if !ok || len(upstreams) == 0 {
		t.Fatal("fixture has no upstreams")
	}
	first, ok := upstreams[0].(map[string]any)
	if !ok {
		t.Fatal("fixture upstream is not an object")
	}
	first["base_url"] = "http://192.168.1.20:8080"
	encoded, err := json.Marshal(body)
	if err != nil {
		t.Fatal(err)
	}
	validateSnapshotSchema(t, encoded)
	delete(body, "upstream_egress")
	noPolicy, err := json.Marshal(body)
	if err != nil {
		t.Fatal(err)
	}
	// The schema cannot know the deployment default; an absent field must stay
	// structurally valid for an environment-relaxed deployment.
	validateSnapshotSchema(t, noPolicy)
	body["upstream_egress"] = map[string]any{"allow_insecure": false}
	strict, err := json.Marshal(body)
	if err != nil {
		t.Fatal(err)
	}
	if err = snapshotSchemaError(t, strict); err == nil {
		t.Fatal("strict schema accepted an http upstream")
	}
}

func snapshotSchemaError(t *testing.T, body []byte) error {
	t.Helper()
	raw, err := os.ReadFile("../../../docs/schemas/config.schema.json")
	if err != nil {
		t.Fatal(err)
	}
	doc, err := jsonschema.UnmarshalJSON(bytes.NewReader(raw))
	if err != nil {
		t.Fatal(err)
	}
	compiler := jsonschema.NewCompiler()
	if err = compiler.AddResource("https://token-ne.test/config.schema.json", doc); err != nil {
		t.Fatal(err)
	}
	schema, err := compiler.Compile("https://token-ne.test/config.schema.json")
	if err != nil {
		t.Fatal(err)
	}
	value, err := jsonschema.UnmarshalJSON(bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	return schema.Validate(value)
}
