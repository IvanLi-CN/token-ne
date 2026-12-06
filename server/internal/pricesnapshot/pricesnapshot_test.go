package pricesnapshot

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/store"
)

func TestParseKeepsOnlyFirstPartyProviders(t *testing.T) {
	body := []byte(`{
		"openai": {"models": {"gpt-4o": {"release_date": "2024-05-13", "cost": {"input": 2.5, "output": 10, "cache_read": 1.25}}}},
		"aggregator": {"models": {"gpt-4o": {"cost": {"input": 1}}}},
		"zhipuai": {"models": {"glm-5.4": {"release_date": "2026-11-23", "cost": {"input": 0.6, "output": 2.2}}}}
	}`)
	rows, err := parse(body)
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 2 {
		t.Fatalf("rows = %d, want 2", len(rows))
	}
	if rows[0].SourceModelID != "openai/gpt-4o" || rows[0].Vendor != "openai" {
		t.Fatalf("first row = %+v", rows[0])
	}
	if rows[0].Input == nil || *rows[0].Input != 2.5 || rows[0].Output == nil || *rows[0].Output != 10 {
		t.Fatalf("first row prices = %+v", rows[0])
	}
	if rows[0].ReleasedAt == nil || rows[0].ReleasedAt.Format("2006-01-02") != "2024-05-13" {
		t.Fatalf("first row release = %v", rows[0].ReleasedAt)
	}
	if rows[1].SourceModelID != "zhipuai/glm-5.4" || rows[1].Input == nil || *rows[1].Input != 0.6 {
		t.Fatalf("second row = %+v", rows[1])
	}
}

func TestParseRejectsUnusablePayloads(t *testing.T) {
	if _, err := parse([]byte(`{`)); err == nil {
		t.Fatal("invalid JSON accepted")
	}
	if _, err := parse([]byte(`{"aggregator":{"models":{"x":{"cost":{"input":1}}}}}`)); err == nil {
		t.Fatal("payload without first-party rows accepted")
	}
}

func TestParseKeepsTiersAndExtraTokenDimensions(t *testing.T) {
	body := []byte(`{
		"google": {"models": {"gemini": {"cost": {
			"input": 1, "output": 4, "cache_read": 0.1, "cache_write": 1.25,
			"reasoning": 5, "input_audio": 2, "output_audio": 3,
			"tiers": [{"input": 2, "output": 8, "cache_read": 0.2, "tier": {"type": "context", "size": 200000}}]
		}}}}
	}`)
	rows, err := parse(body)
	if err != nil {
		t.Fatal(err)
	}
	row := rows[0]
	if row.Reasoning == nil || *row.Reasoning != 5 || row.AudioIn == nil || *row.AudioIn != 2 || row.AudioOut == nil || *row.AudioOut != 3 {
		t.Fatalf("extra dimensions = %+v", row)
	}
	if len(row.Tiers) != 1 || row.Tiers[0].ThresholdTokens != 200000 || row.Tiers[0].Input == nil || *row.Tiers[0].Input != 2 {
		t.Fatalf("tiers = %+v", row.Tiers)
	}

	base, err := Hash([]store.PriceSnapshotRow{row})
	if err != nil {
		t.Fatal(err)
	}
	row.Tiers[0].Input = new(9.0)
	tierChanged, err := Hash([]store.PriceSnapshotRow{row})
	if err != nil {
		t.Fatal(err)
	}
	if base == tierChanged {
		t.Fatal("tier-only change did not change the hash")
	}
}

func TestSnapshotTiersAcceptsContextOver200k(t *testing.T) {
	input := 4.0
	tiers := snapshotTiers(nil, &modelsDevCost{Input: &input})
	if len(tiers) != 1 || tiers[0].ThresholdTokens != 200000 || tiers[0].Input == nil || *tiers[0].Input != 4 {
		t.Fatalf("tiers = %+v", tiers)
	}
}

func TestHashChangesWithContent(t *testing.T) {
	input := 2.5
	rows := []store.PriceSnapshotRow{{SourceModelID: "openai/gpt-4o", Input: &input}}
	first, err := Hash(rows)
	if err != nil {
		t.Fatal(err)
	}
	second, err := Hash(rows)
	if err != nil {
		t.Fatal(err)
	}
	if first != second {
		t.Fatalf("hash is not stable: %s != %s", first, second)
	}
	rows[0].Input = new(3.0)
	changed, err := Hash(rows)
	if err != nil {
		t.Fatal(err)
	}
	if changed == first {
		t.Fatal("hash did not change with price")
	}
}

func TestActiveRequiresBothFeatures(t *testing.T) {
	tests := []struct {
		name   string
		states map[string]store.FeatureState
		want   bool
	}{
		{
			name: "both enabled",
			states: map[string]store.FeatureState{
				"prices.sync":         {Value: json.RawMessage(`true`)},
				"prices.auto_refresh": {Value: json.RawMessage(`true`)},
			},
			want: true,
		},
		{
			name: "auto refresh off",
			states: map[string]store.FeatureState{
				"prices.sync":         {Value: json.RawMessage(`true`)},
				"prices.auto_refresh": {Value: json.RawMessage(`false`)},
			},
			want: false,
		},
		{
			name: "price sync off",
			states: map[string]store.FeatureState{
				"prices.sync":         {Value: json.RawMessage(`false`)},
				"prices.auto_refresh": {Value: json.RawMessage(`true`)},
			},
			want: false,
		},
		{
			name: "auto refresh missing",
			states: map[string]store.FeatureState{
				"prices.sync": {Value: json.RawMessage(`true`)},
			},
			want: false,
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			service := &Service{Store: &fakeStore{states: tc.states}}
			got, err := service.active(context.Background())
			if err != nil {
				t.Fatal(err)
			}
			if got != tc.want {
				t.Fatalf("active = %v, want %v", got, tc.want)
			}
		})
	}
}

type fakeStore struct {
	states map[string]store.FeatureState
}

func (f *fakeStore) SavePriceSnapshot(context.Context, string, string, time.Time, []store.PriceSnapshotRow, store.Audit) (store.PriceSnapshot, bool, error) {
	return store.PriceSnapshot{}, false, nil
}

func (f *fakeStore) PriceSnapshotState(context.Context, string) (store.PriceSnapshotState, error) {
	return store.PriceSnapshotState{}, nil
}

func (f *fakeStore) ScheduledTask(context.Context, string) (store.ScheduledTask, error) {
	return store.ScheduledTask{}, nil
}

func (f *fakeStore) SetPriceSnapshotTaskEnabled(context.Context, bool, string, store.Audit) error {
	return nil
}

func (f *fakeStore) ClaimDueScheduledTask(context.Context, string, time.Duration) (store.ScheduledTask, bool, error) {
	return store.ScheduledTask{}, false, nil
}

func (f *fakeStore) StartScheduledTaskRun(context.Context, string, string) (store.ScheduledTaskRun, error) {
	return store.ScheduledTaskRun{}, nil
}

func (f *fakeStore) FinishScheduledTaskRun(context.Context, string, string, any, *string) error {
	return nil
}

func (f *fakeStore) FinishScheduledTask(context.Context, string, bool, *string, *time.Time, *time.Time, bool, store.Audit) error {
	return nil
}

func (f *fakeStore) FeatureStates(context.Context) (map[string]store.FeatureState, error) {
	return f.states, nil
}

func (f *fakeStore) BusinessTimezone(context.Context) (string, bool, error) {
	return "", false, nil
}
