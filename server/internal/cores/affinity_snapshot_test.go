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
		name     string
		declared []string
		enabled  bool
		want     bool
	}{
		{"declared", declaring, true, true},
		{"declared but disabled", declaring, false, false},
		{"not declared", coreFeaturesOnly, true, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			db := routingSnapshotDB(nil, nil, tc.declared, true)
			if !tc.enabled {
				base := db.row
				db.row = func(q string, args []any) fakeRow {
					if strings.Contains(q, "feature_states") {
						return fakeRow{values: []any{false}}
					}
					return base(q, args)
				}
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
			if tc.want && body.AffinityManualEpoch != 0 {
				t.Fatalf("manual epoch = %d, want 0", body.AffinityManualEpoch)
			}
		})
	}
}
