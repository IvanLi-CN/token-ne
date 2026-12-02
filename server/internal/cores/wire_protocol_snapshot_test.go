package cores

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"
)

func wireProtocolDeclared() []string {
	return append(append([]string{}, coreFeaturesOnly...), FeatureProtocolConversion)
}

// wireProtocolSnapshotRows reuses the routing world and optionally declares a
// wire protocol on its single upstream.
func wireProtocolSnapshotRows(protocol *string) (keys, models, entries, capabilities json.RawMessage) {
	keys, models, entries, capabilities = routingSnapshotRows()
	if protocol != nil {
		var upstreams []map[string]any
		if err := json.Unmarshal(entries, &upstreams); err != nil {
			panic(err)
		}
		upstreams[0]["wire_protocol"] = *protocol
		entries, _ = json.Marshal(upstreams)
	}
	return keys, models, entries, capabilities
}

func wireProtocolDB(declared []string, protocol *string) *fakeDB {
	db := routingSnapshotDB(nil, nil, declared, true)
	base := db.row
	db.row = func(q string, args []any) fakeRow {
		if strings.Contains(q, "jsonb_agg") {
			keys, models, entries, capabilities := wireProtocolSnapshotRows(protocol)
			return fakeRow{values: []any{keys, models, entries, capabilities}}
		}
		return base(q, args)
	}
	return db
}

func wireProtocolBody(t *testing.T, body []byte) struct {
	Features  map[string]bool `json:"features"`
	Upstreams []struct {
		WireProtocol *string `json:"wire_protocol"`
	} `json:"upstreams"`
} {
	t.Helper()
	var parsed struct {
		Features  map[string]bool `json:"features"`
		Upstreams []struct {
			WireProtocol *string `json:"wire_protocol"`
		} `json:"upstreams"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil {
		t.Fatal(err)
	}
	return parsed
}

func TestSnapshotWireProtocolForDeclaringCore(t *testing.T) {
	protocol := "openai_chat_completions"
	db := wireProtocolDB(wireProtocolDeclared(), &protocol)
	snapshot, err := buildRoutingSnapshot(t, db, false)
	if err != nil {
		t.Fatal(err)
	}
	body := wireProtocolBody(t, snapshot.Body)
	if !body.Features[FeatureProtocolConversion] {
		t.Fatal("protocol_conversion feature missing")
	}
	if len(body.Upstreams) != 1 || body.Upstreams[0].WireProtocol == nil || *body.Upstreams[0].WireProtocol != protocol {
		t.Fatalf("upstream wire protocol = %+v", body.Upstreams)
	}
	validateSnapshotSchema(t, snapshot.Body)
}

// A core that cannot convert must never receive the value: the field would
// make it speak the downstream protocol to a differently shaped upstream, and
// omitting it would silently change routing. The publication fails instead.
func TestSnapshotWireProtocolRejectedForLegacyCore(t *testing.T) {
	protocol := "openai_responses"
	db := wireProtocolDB(coreFeaturesOnly, &protocol)
	if _, err := buildRoutingSnapshot(t, db, false); !errors.Is(err, ErrFeature) {
		t.Fatalf("legacy core build = %v, want ErrFeature", err)
	}
	// The override path is a manual render, not a capability bypass: it must not
	// publish a body the legacy core cannot enforce.
	if _, err := buildRoutingSnapshot(t, db, true); !errors.Is(err, ErrFeature) {
		t.Fatalf("override build = %v, want ErrFeature", err)
	}
}

func TestSnapshotWireProtocolOmittedWhenUnset(t *testing.T) {
	for _, declared := range [][]string{coreFeaturesOnly, wireProtocolDeclared()} {
		snapshot, err := buildRoutingSnapshot(t, wireProtocolDB(declared, nil), false)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(snapshot.Body), "wire_protocol") {
			t.Fatalf("unset wire protocol was published: %s", snapshot.Body)
		}
		if wireProtocolBody(t, snapshot.Body).Features[FeatureProtocolConversion] {
			t.Fatal("protocol_conversion set without content")
		}
		validateSnapshotSchema(t, snapshot.Body)
	}
}

// The body-derived requirement is the same rule the runtime admission uses.
func TestSnapshotFeaturesRequiresProtocolConversion(t *testing.T) {
	required, err := SnapshotFeatures([]byte(`{"features":{},"upstreams":[{"id":"a","wire_protocol":"openai_responses"}]}`))
	if err != nil {
		t.Fatal(err)
	}
	if len(required) != 1 || required[0] != FeatureProtocolConversion {
		t.Fatalf("requirements = %v", required)
	}
	required, err = SnapshotFeatures([]byte(`{"features":{},"upstreams":[{"id":"a","wire_protocol":null}]}`))
	if err != nil || len(required) != 0 {
		t.Fatalf("null wire protocol requirements = %v err=%v", required, err)
	}
}

func TestValidateSnapshotRejectsUngatedWireProtocol(t *testing.T) {
	err := ValidateSnapshot([]byte(`{"config_schema_version":2,"features":{},"upstreams":[{"id":"a","wire_protocol":"openai_responses"}]}`))
	var invalid *SnapshotValidationError
	if !errors.As(err, &invalid) || len(invalid.Details) != 1 || invalid.Details[0].Path != "upstreams[0].wire_protocol" {
		t.Fatalf("ungated wire protocol = %v", err)
	}
}
