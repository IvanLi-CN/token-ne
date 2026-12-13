package cores

import (
	"encoding/json"
	"errors"
	"fmt"
	"testing"
)

func bindingTierSnapshot(schema int, upstreamTier, tierField string, enabled bool) []byte {
	enabledField := "false"
	if enabled {
		enabledField = "true"
	}
	upstreamEnabled := "false"
	if upstreamTier == "primary" || upstreamTier == "standard" || upstreamTier == "last_resort" {
		upstreamEnabled = "true"
	}
	upstreamTierField := fmt.Sprintf(`,"tier":"%s"`, upstreamTier)
	if schema < 3 {
		upstreamTierField = ""
	}
	return []byte(fmt.Sprintf(`{"config_schema_version":%d,"features":{},"models":[{"model_id":"m","kind":"chat"}],"upstreams":[{"id":"0193f0c2-7b1a-7c3e-9f00-0000000000c1","enabled":%s%s}],"upstream_models":[{"upstream_id":"0193f0c2-7b1a-7c3e-9f00-0000000000c1","model_id":"m","upstream_model_id":"x","enabled":%s%s}],"model_routes":[],"upstream_policies":[]}`,
		schema, upstreamEnabled, upstreamTierField, enabledField, tierField))
}

func TestValidateSnapshotBindingTiers(t *testing.T) {
	for _, tc := range []struct {
		name         string
		schema       int
		upstreamTier string
		tierField    string
		enabled      bool
		want         string
	}{
		{"schema 4 inherit", 4, "standard", `,"tier":null`, true, ""},
		{"schema 4 override", 4, "standard", `,"tier":"primary"`, true, ""},
		{"schema 4 override on disabled upstream", 4, "disabled", `,"tier":"primary"`, true, ""},
		{"schema 4 blocked enabled", 4, "standard", `,"tier":"blocked"`, true, "upstream_models[0].enabled"},
		{"schema 4 missing tier", 4, "standard", "", true, "upstream_models[0].tier"},
		{"schema 3 tier", 3, "standard", `,"tier":"primary"`, true, "upstream_models[0].tier"},
		{"schema 2 tier", 2, "standard", `,"tier":"primary"`, true, "upstream_models[0].tier"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			err := ValidateSnapshot(bindingTierSnapshot(tc.schema, tc.upstreamTier, tc.tierField, tc.enabled))
			if tc.want == "" {
				if err != nil {
					t.Fatalf("valid binding tier rejected: %v", err)
				}
				return
			}
			var rejection *SnapshotValidationError
			if !errors.As(err, &rejection) || rejection.Details[0].Path != tc.want {
				t.Fatalf("rejection = %v, want path %s", err, tc.want)
			}
		})
	}
}

func TestApplyBindingTierCompatibility(t *testing.T) {
	upstreams := []encryptedUpstream{{ID: "u1", Tier: "standard", Enabled: true}}
	inherit := []byte(`[{"upstream_id":"u1","model_id":"m","upstream_model_id":"x","enabled":true,"tier":null}]`)

	out, gated, err := applyBindingTierCompatibility(inherit, upstreams, 4)
	if err != nil || gated {
		t.Fatalf("schema 4 inherit gated=%v err=%v", gated, err)
	}
	var items []map[string]json.RawMessage
	if err = json.Unmarshal(out, &items); err != nil {
		t.Fatal(err)
	}
	if string(items[0]["tier"]) != "null" || string(items[0]["enabled"]) != "true" {
		t.Fatalf("schema 4 projection = %s", out)
	}

	out, gated, err = applyBindingTierCompatibility(inherit, upstreams, 3)
	if err != nil || gated {
		t.Fatalf("schema 3 inherit gated=%v err=%v", gated, err)
	}
	items = nil
	if err = json.Unmarshal(out, &items); err != nil {
		t.Fatal(err)
	}
	if _, ok := items[0]["tier"]; ok {
		t.Fatalf("schema 3 projection kept tier: %s", out)
	}
	if string(items[0]["enabled"]) != "true" {
		t.Fatalf("schema 3 enabled = %s", items[0]["enabled"])
	}

	override := []byte(`[{"upstream_id":"u1","model_id":"m","upstream_model_id":"x","enabled":true,"tier":"primary"}]`)
	if _, gated, _ = applyBindingTierCompatibility(override, upstreams, 3); !gated {
		t.Fatal("schema 3 must gate a primary binding that differs from the standard upstream")
	}
	out, gated, err = applyBindingTierCompatibility(inherit, upstreams, 2)
	if err != nil || gated {
		t.Fatalf("schema 2 inherit gated=%v err=%v", gated, err)
	}
	items = nil
	if err = json.Unmarshal(out, &items); err != nil {
		t.Fatal(err)
	}
	if _, ok := items[0]["tier"]; ok {
		t.Fatalf("schema 2 projection kept tier: %s", out)
	}
	if _, gated, _ = applyBindingTierCompatibility(override, upstreams, 2); !gated {
		t.Fatal("schema 2 must gate a primary binding that differs from the standard upstream")
	}
	disabledUpstream := []encryptedUpstream{{ID: "u1", Tier: "disabled", Enabled: false}}
	out, gated, err = applyBindingTierCompatibility(override, disabledUpstream, 4)
	if err != nil || gated {
		t.Fatalf("schema 4 override on disabled upstream gated=%v err=%v", gated, err)
	}
	items = nil
	if err = json.Unmarshal(out, &items); err != nil {
		t.Fatal(err)
	}
	if string(items[0]["enabled"]) != "true" {
		t.Fatalf("override on disabled upstream must be routable: %s", out)
	}
}
