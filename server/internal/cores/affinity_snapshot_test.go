package cores

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/google/uuid"
)

func TestSnapshotAffinityCapabilityGate(t *testing.T) {
	declaring := append(append([]string{}, coreFeaturesOnly...), FeatureConversationAffinity)
	for _, tc := range []struct {
		name      string
		declared  []string
		enabled   bool
		want      bool
		wantEpoch int64
	}{
		{"declared", declaring, true, true, 7},
		{"declared but disabled", declaring, false, false, 0},
		{"not declared", coreFeaturesOnly, true, false, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			db := routingSnapshotDB(nil, nil, tc.declared, true)
			base := db.row
			db.row = func(q string, args []any) fakeRow {
				if strings.Contains(q, "affinity_manual_epoch") {
					return fakeRow{values: []any{int64(7)}}
				}
				if !tc.enabled && strings.Contains(q, "feature_states") {
					return fakeRow{values: []any{[]byte(`false`)}}
				}
				return base(q, args)
			}
			s := Snapshots{DB: db, Master: make([]byte, 32),
				Token: "token", BaseURL: "http://api:8080"}
			snapshot, err := s.Build(context.Background(), uuid.NewString(), false)
			if err != nil {
				t.Fatal(err)
			}
			var body struct {
				Features            map[string]bool `json:"features"`
				AffinityManualEpoch int64           `json:"affinity_manual_epoch"`
			}
			if err := json.Unmarshal(snapshot.Body, &body); err != nil {
				t.Fatal(err)
			}
			got, ok := body.Features[FeatureConversationAffinity]
			if tc.want && (!ok || !got) {
				t.Fatalf("features.conversation_affinity = %v (present %v), want true", got, ok)
			}
			if !tc.want && ok && got {
				t.Fatalf("non-declaring core received features.conversation_affinity=true")
			}
			if body.AffinityManualEpoch != tc.wantEpoch {
				t.Fatalf("manual epoch = %d, want %d", body.AffinityManualEpoch, tc.wantEpoch)
			}
		})
	}
}
