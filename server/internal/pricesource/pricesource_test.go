package pricesource

import (
	"strings"
	"testing"
	"time"
)

func TestExplicitMappingIsTheOnlyMatch(t *testing.T) {
	d := Dataset{
		Version: "v1", SourceID: "test", Name: "test", FetchedAt: time.Now().UTC(), Note: "note",
		Models: []Entry{
			{SourceModelID: "OpenAI/GPT_4o", Input: new(2.5), Output: new(10.0)},
			{SourceModelID: "gpt-4o", Input: new(3.0), Output: new(12.0)},
		},
	}
	quotes, err := Builtin{}.Quotes(d, []Target{
		{LedgerID: "ledger-exact", SourceID: "test", SourceModelID: "OpenAI/GPT_4o"},
		{LedgerID: "ledger-name", SourceID: "test", SourceModelID: "openai/gpt_4o"},
		{LedgerID: "ledger-empty", SourceID: "test"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if quotes[0].MatchMethod != MatchExplicit || quotes[0].Status != StatusSafe {
		t.Fatalf("mapped quote = %+v", quotes[0])
	}
	if quotes[0].LedgerID != "ledger-exact" || quotes[0].SourceID != "test" ||
		quotes[0].SourceModelID == nil || *quotes[0].SourceModelID != "OpenAI/GPT_4o" {
		t.Fatalf("mapped identity = %+v", quotes[0])
	}
	// A mapping to a row the dataset lacks stays missing; a similarly named row
	// is never used as a fallback.
	if quotes[1].MatchMethod != MatchNone || quotes[1].Status != StatusMissing || quotes[1].Proposed != nil {
		t.Fatalf("target mapped to a missing row = %+v", quotes[1])
	}
	if quotes[2].MatchMethod != MatchNone || quotes[2].Status != StatusMissing || quotes[2].SourceModelID != nil {
		t.Fatalf("unmapped target = %+v", quotes[2])
	}
}

func TestQuoteGenerationStatuses(t *testing.T) {
	now := time.Now().UTC()
	rev := "00000000-0000-0000-0000-000000000001"
	d := Dataset{
		Version: "v1", SourceID: "test", Name: "test", FetchedAt: now, Note: "note",
		Models: []Entry{
			{SourceModelID: "gpt-4o-mini", Input: new(0.15), Cached: new(0.075), Output: new(0.6)},
			{SourceModelID: "OpenAI/GPT_4o", Input: new(2.5), Cached: new(1.25), Output: new(10.0)},
			{SourceModelID: "openai/gpt-4.1", Input: new(2.0), Output: new(8.0)},
			{SourceModelID: "meta-llama/Llama-3.3-70B-Instruct", Input: new(0.59), Output: new(0.79)},
			{SourceModelID: "locked-model", Input: new(9.0), Output: new(9.0)},
		},
	}
	upstreamID := "00000000-0000-0000-0000-000000000002"
	quotes, err := Builtin{}.Quotes(d, []Target{
		{LedgerID: "ledger-mini", SourceID: "test", SourceModelID: "gpt-4o-mini",
			RevisionID: &rev, UpdatedAt: &now,
			Current: &Billing{Input: new(0.15), Cached: new(0.075), Output: new(0.6)}},
		{LedgerID: "ledger-4o", SourceID: "test", SourceModelID: "OpenAI/GPT_4o",
			RevisionID: &rev, UpdatedAt: &now,
			Current: &Billing{Input: new(1.0), Cached: new(1.0), Output: new(1.0)}},
		{LedgerID: "ledger-41", SourceID: "test", SourceModelID: "openai/gpt-4.1",
			RevisionID: &rev, UpdatedAt: &now,
			Current: &Billing{Input: new(1.0), Output: new(1.0)}},
		{LedgerID: "ledger-llama", UpstreamID: &upstreamID, SourceID: "test",
			SourceModelID: "meta-llama/Llama-3.3-70B-Instruct", UpdatedAt: &now},
		{LedgerID: "ledger-locked", SourceID: "test", SourceModelID: "locked-model",
			RevisionID: &rev, UpdatedAt: &now, Locked: true,
			Current: &Billing{Input: new(1.0)}},
		{LedgerID: "ledger-missing", SourceID: "test", SourceModelID: "no-such-row",
			RevisionID: &rev, UpdatedAt: &now, Current: &Billing{Input: new(1.0)}},
		{LedgerID: "ledger-unmapped", SourceID: "test", RevisionID: &rev, UpdatedAt: &now,
			Current: &Billing{Input: new(1.0)}},
	})
	if err != nil {
		t.Fatal(err)
	}
	for i, tc := range []struct {
		method string
		status string
	}{
		{MatchExplicit, StatusIgnored},
		{MatchExplicit, StatusSafe},
		{MatchExplicit, StatusSafe},
		{MatchExplicit, StatusSafe},
		{MatchExplicit, StatusConflict},
		{MatchNone, StatusMissing},
		{MatchNone, StatusMissing},
	} {
		if quotes[i].MatchMethod != tc.method || quotes[i].Status != tc.status {
			t.Fatalf("quote %d %s = method %s status %s, want %s/%s: %+v",
				i, quotes[i].LedgerID, quotes[i].MatchMethod, quotes[i].Status, tc.method, tc.status, quotes[i])
		}
	}
	if quotes[4].Locked && quotes[4].Status != StatusConflict {
		t.Fatalf("locked target must be a conflict: %+v", quotes[4])
	}
	if quotes[5].Proposed != nil || quotes[5].SourceModelID == nil || *quotes[5].SourceModelID != "no-such-row" {
		t.Fatalf("missing dataset row must keep the mapping identity without a proposal: %+v", quotes[5])
	}
}

func TestDatasetValidation(t *testing.T) {
	valid := Dataset{Version: "v1", SourceID: "test", Name: "test", FetchedAt: time.Now().UTC(), Note: "note",
		Models: []Entry{{SourceModelID: "a", Input: new(1.0)}}}
	if err := (Builtin{}).Validate(valid); err != nil {
		t.Fatalf("valid dataset: %v", err)
	}
	cases := map[string]Dataset{
		"missing source":  {Version: "v1", Name: "test", FetchedAt: time.Now().UTC(), Note: "note"},
		"missing version": {SourceID: "test", Name: "test", FetchedAt: time.Now().UTC(), Note: "note"},
		"missing time":    {Version: "v1", SourceID: "test", Name: "test", Note: "note"},
		"duplicate row":   {Version: "v1", SourceID: "test", Name: "test", FetchedAt: time.Now().UTC(), Note: "note", Models: []Entry{{SourceModelID: "a", Input: new(1.0)}, {SourceModelID: "a", Input: new(2.0)}}},
		"empty prices":    {Version: "v1", SourceID: "test", Name: "test", FetchedAt: time.Now().UTC(), Note: "note", Models: []Entry{{SourceModelID: "a"}}},
		"negative price":  {Version: "v1", SourceID: "test", Name: "test", FetchedAt: time.Now().UTC(), Note: "note", Models: []Entry{{SourceModelID: "a", Input: new(-1.0)}}},
		"note too long":   {Version: "v1", SourceID: "test", Name: "test", FetchedAt: time.Now().UTC(), Note: "note", Models: []Entry{{SourceModelID: "a", Input: new(1.0), PriceNote: strings.Repeat("价", 1025)}}},
		"note control":    {Version: "v1", SourceID: "test", Name: "test", FetchedAt: time.Now().UTC(), Note: "note", Models: []Entry{{SourceModelID: "a", Input: new(1.0), PriceNote: "bad\nnote"}}},
		"note whitespace": {Version: "v1", SourceID: "test", Name: "test", FetchedAt: time.Now().UTC(), Note: "note", Models: []Entry{{SourceModelID: "a", Input: new(1.0), PriceNote: "   "}}},
	}
	for name, d := range cases {
		if err := (Builtin{}).Validate(d); err == nil {
			t.Fatalf("%s: expected validation error", name)
		}
	}
}

func TestBuiltinDatasetLoads(t *testing.T) {
	adapter := Builtin{}
	d, err := adapter.Fetch(BuiltinID)
	if err != nil {
		t.Fatal(err)
	}
	if d.SourceID != BuiltinID || d.Version == "" || d.FetchedAt.IsZero() || d.Note == "" || len(d.Models) == 0 {
		t.Fatalf("incomplete builtin dataset: %+v", d)
	}
	if _, err = adapter.Fetch("https://example.test/prices.json"); err != ErrSourceNotFound {
		t.Fatalf("arbitrary source fetch = %v, want ErrSourceNotFound", err)
	}
}

// The official DeepSeek identity is billed at the published standard (peak)
// rate, and its display-only note explains the off-peak window. The resale row
// must not survive as a second identity for the same model.
func TestBuiltinDeepSeekStandardRatesAndNote(t *testing.T) {
	d, err := loadBuiltin()
	if err != nil {
		t.Fatal(err)
	}
	var canonical *Entry
	for i := range d.Models {
		switch d.Models[i].SourceModelID {
		case "deepseek/deepseek-v4.1-flash-1017":
			canonical = &d.Models[i]
		case "mistral/deepseek-v4-1-flash-1017":
			t.Fatal("resale row must not shadow the official DeepSeek identity")
		}
	}
	if canonical == nil {
		t.Fatal("canonical DeepSeek row is missing")
	}
	for _, tc := range []struct {
		name string
		got  *float64
		want float64
	}{
		{"input", canonical.Input, 0.3},
		{"cached input", canonical.Cached, 0.006},
		{"reasoning", canonical.Reasoning, 1.2},
		{"output", canonical.Output, 1.2},
	} {
		if tc.got == nil {
			t.Fatalf("%s rate is missing", tc.name)
		}
		if *tc.got != tc.want {
			t.Fatalf("%s rate = %v, want %v", tc.name, *tc.got, tc.want)
		}
	}
	if !strings.Contains(canonical.PriceNote, "峰时") {
		t.Fatalf("price note = %q", canonical.PriceNote)
	}

	quotes, err := Builtin{}.Quotes(d, []Target{{
		LedgerID:      "ledger-deepseek",
		SourceID:      BuiltinID,
		SourceModelID: "deepseek/deepseek-v4.1-flash-1017",
	}})
	if err != nil {
		t.Fatal(err)
	}
	q := quotes[0]
	if q.MatchMethod != MatchExplicit || q.Status != StatusSafe {
		t.Fatalf("quote = %s/%s", q.MatchMethod, q.Status)
	}
	if q.SourceModelID == nil || *q.SourceModelID != "deepseek/deepseek-v4.1-flash-1017" {
		t.Fatalf("source model = %v", q.SourceModelID)
	}
	if q.Proposed == nil || q.Proposed.Input == nil || *q.Proposed.Input != 0.3 ||
		q.Proposed.Cached == nil || *q.Proposed.Cached != 0.006 ||
		q.Proposed.Output == nil || *q.Proposed.Output != 1.2 {
		t.Fatalf("proposed = %+v", q.Proposed)
	}
}

func TestPartialSourceRowKeepsConfiguredDimensions(t *testing.T) {
	currentWrite, currentAudio := 1.25, 3.5
	price := 0.5
	dataset := Dataset{Models: []Entry{{SourceModelID: "gpt-4o", Input: &price, Output: &price}}}
	targets := []Target{{
		LedgerID:      "ledger-gpt-4o",
		SourceID:      "test",
		SourceModelID: "gpt-4o",
		Current:       &Billing{CacheWrite: &currentWrite, AudioIn: &currentAudio, Input: &price},
	}}
	quotes := generateQuotes(dataset, targets)
	if len(quotes) != 1 || quotes[0].Proposed == nil {
		t.Fatalf("quote = %+v", quotes)
	}
	got := quotes[0].Proposed
	if got.CacheWrite == nil || *got.CacheWrite != currentWrite {
		t.Fatalf("cache_write dropped: %+v", got)
	}
	if got.AudioIn == nil || *got.AudioIn != currentAudio {
		t.Fatalf("audio_in dropped: %+v", got)
	}
	if quotes[0].Status != StatusSafe {
		t.Fatalf("status = %s, want safe", quotes[0].Status)
	}
}
