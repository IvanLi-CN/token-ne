package migrations

import (
	"io/fs"
	"strings"
	"testing"
)

// TestUpstreamBindingTierMigrationText pins the tier column, the enabled
// backfill and the reverse migration. The DB-backed suite exercises the same
// statements through goose; this keeps the contract visible without a database.
func TestUpstreamBindingTierMigrationText(t *testing.T) {
	b, e := fs.ReadFile(FS, "00054_upstream_binding_tiers.sql")
	if e != nil {
		t.Fatal(e)
	}
	text := string(b)
	up := strings.Split(strings.Split(text, "-- +goose Up")[1], "-- +goose Down")[0]
	down := strings.Split(text, "-- +goose Down")[1]
	for _, want := range []string{
		"add column tier text",
		"check (tier is null or tier in ('primary', 'standard', 'last_resort', 'blocked', 'disabled'))",
		"set tier = case when enabled then null else 'disabled' end",
		"drop column enabled",
		"create index upstream_models_tier_idx",
	} {
		if !strings.Contains(up, want) {
			t.Errorf("up migration missing %q", want)
		}
	}
	for _, want := range []string{
		"add column enabled boolean not null default false",
		"set enabled = tier is null or tier in ('primary', 'standard', 'last_resort')",
		"drop column tier",
	} {
		if !strings.Contains(down, want) {
			t.Errorf("down migration missing %q", want)
		}
	}
}
