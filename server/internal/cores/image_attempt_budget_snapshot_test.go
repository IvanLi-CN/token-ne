package cores

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/google/uuid"
)

// The closed upstream field set must accept the budget key; otherwise every
// publication of an upstream that carries one fails as an unknown field.
func TestValidateSnapshotAcceptsImageMaxAttempts(t *testing.T) {
	body := []byte(`{
		"config_schema_version": 2,
		"features": {"image_attempt_budget": true},
		"upstreams": [{"id":"0193f0c2-7b1a-7c3e-9f00-0000000000c1","image_max_attempts": 3}]
	}`)
	if err := ValidateSnapshot(body); err != nil {
		t.Fatalf("budget field rejected: %v", err)
	}
}

// A core that does not declare the capability must not be sent a value above 1:
// it would ignore the budget. The publisher rejects the same body the core
// answers with 422, and the value stays inside the contract range.
func TestValidateSnapshotRejectsImageMaxAttemptsWithoutFeature(t *testing.T) {
	for _, tc := range []struct {
		name string
		body string
	}{
		{"missing feature", `{"config_schema_version":2,"upstreams":[{"id":"0193f0c2-7b1a-7c3e-9f00-0000000000c1","image_max_attempts":2}]}`},
		{"feature false", `{"config_schema_version":2,"features":{"image_attempt_budget":false},"upstreams":[{"id":"0193f0c2-7b1a-7c3e-9f00-0000000000c1","image_max_attempts":10}]}`},
		// A schema 1 body is rendered for an older reader, but the rule is the same.
		{"schema one", `{"config_schema_version":1,"upstreams":[{"id":"0193f0c2-7b1a-7c3e-9f00-0000000000c1","image_max_attempts":2}]}`},
	} {
		err := ValidateSnapshot([]byte(tc.body))
		var rejection *SnapshotValidationError
		if !errors.As(err, &rejection) || rejection.Details[0].Path != "upstreams[0].image_max_attempts" {
			t.Fatalf("%s: %v", tc.name, err)
		}
	}

	// One attempt is the default and needs no capability, in either shape.
	for _, version := range []string{"1", "2"} {
		body := []byte(`{"config_schema_version":` + version + `,"upstreams":[{"id":"0193f0c2-7b1a-7c3e-9f00-0000000000c1","image_max_attempts":1}]}`)
		if err := ValidateSnapshot(body); err != nil {
			t.Fatalf("schema %s default budget rejected: %v", version, err)
		}
	}

	// Values outside the contract range never reach a core.
	for _, value := range []string{"0", "11", `"3"`, "null"} {
		body := []byte(`{"config_schema_version":2,"features":{"image_attempt_budget":true},"upstreams":[{"id":"0193f0c2-7b1a-7c3e-9f00-0000000000c1","image_max_attempts":` + value + `}]}`)
		err := ValidateSnapshot(body)
		var rejection *SnapshotValidationError
		if !errors.As(err, &rejection) || rejection.Details[0].Path != "upstreams[0].image_max_attempts" {
			t.Fatalf("budget %s: %v", value, err)
		}
	}
}

// buildBudgetSnapshot renders the standard snapshot fixture with one upstream
// carrying the given image attempt budget.
func buildBudgetSnapshot(t *testing.T, declared []string, attempts int) Snapshot {
	t.Helper()
	keys, models, entries, capabilities := routingSnapshotRows()
	var upstreams []map[string]json.RawMessage
	if err := json.Unmarshal(entries, &upstreams); err != nil || len(upstreams) != 1 {
		t.Fatalf("fixture upstreams: %v", err)
	}
	value, err := json.Marshal(attempts)
	if err != nil {
		t.Fatal(err)
	}
	upstreams[0]["image_max_attempts"] = value
	entries, err = json.Marshal(upstreams)
	if err != nil {
		t.Fatal(err)
	}
	db := routingSnapshotDB(nil, nil, declared, true)
	inner := db.row
	db.row = func(q string, args []any) fakeRow {
		if strings.Contains(q, "jsonb_agg") {
			return fakeRow{values: []any{keys, models, entries, capabilities}}
		}
		return inner(q, args)
	}
	s := Snapshots{DB: db, Master: make([]byte, 32), Token: "token", BaseURL: "http://api:8080"}
	snapshot, err := s.Build(context.Background(), uuid.NewString(), false)
	if err != nil {
		t.Fatal(err)
	}
	return snapshot
}

// The builder publishes the stored budget only to a core that declares
// image_attempt_budget; every other core keeps the single-attempt behaviour it
// was built with, because omission means one attempt.
func TestSnapshotImageAttemptBudgetCapabilityGate(t *testing.T) {
	for _, tc := range []struct {
		name     string
		declared []string
		attempts int
		want     bool
		wantRaw  string
	}{
		{"declaring core", append(append([]string{}, coreFeaturesOnly...), FeatureImageAttemptBudget), 3, true, "3"},
		{"declaring core with the default budget", append(append([]string{}, coreFeaturesOnly...), FeatureImageAttemptBudget), 1, true, "1"},
		{"non-declaring core", coreFeaturesOnly, 3, false, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			snapshot := buildBudgetSnapshot(t, tc.declared, tc.attempts)
			var body struct {
				Features  map[string]bool              `json:"features"`
				Upstreams []map[string]json.RawMessage `json:"upstreams"`
			}
			if err := json.Unmarshal(snapshot.Body, &body); err != nil {
				t.Fatal(err)
			}
			raw, present := body.Upstreams[0]["image_max_attempts"]
			if present != tc.want {
				t.Fatalf("image_max_attempts present = %v, want %v: %s", present, tc.want, snapshot.Body)
			}
			if tc.want {
				if string(raw) != tc.wantRaw {
					t.Fatalf("budget = %s, want %s", raw, tc.wantRaw)
				}
				if !body.Features[FeatureImageAttemptBudget] {
					t.Fatalf("declaring core lost the capability flag: %s", snapshot.Body)
				}
			} else if body.Features[FeatureImageAttemptBudget] {
				t.Fatalf("non-declaring core received the capability flag: %s", snapshot.Body)
			}
			validateSnapshotSchema(t, snapshot.Body)
		})
	}
}
