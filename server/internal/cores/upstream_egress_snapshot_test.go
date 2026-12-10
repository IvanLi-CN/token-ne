package cores

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/google/uuid"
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
