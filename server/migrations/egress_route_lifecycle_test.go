package migrations

import (
	"io/fs"
	"strings"
	"testing"
)

// TestEgressRouteLifecycleMigration pins the schema facts the store and HTTP
// layers rely on: nullable lifecycle columns, the partial route-position index
// and the unconditional index restored on rollback.
func TestEgressRouteLifecycleMigration(t *testing.T) {
	b, e := fs.ReadFile(FS, "00037_egress_route_lifecycle.sql")
	if e != nil {
		t.Fatal(e)
	}
	text := string(b)
	up := strings.Split(strings.Split(text, "-- +goose Up")[1], "-- +goose Down")[0]
	down := strings.Split(text, "-- +goose Down")[1]
	for _, want := range []string{
		"alter table egress_proxies",
		"add column retired_at timestamptz",
		"add column retired_by text",
		"add column retire_reason text",
		"alter table proxy_subscriptions",
		"alter table model_route_rules",
		"add column archived_at timestamptz",
		"add column archived_by text",
		"add column archive_reason text",
		"drop index if exists model_route_rules_scope_position",
		"create unique index model_route_rules_scope_position",
		"where archived_at is null",
	} {
		if !strings.Contains(up, want) {
			t.Errorf("up migration missing %q", want)
		}
	}
	if strings.Contains(up, "add column retired_at timestamptz not null") || strings.Contains(up, "add column archived_at timestamptz not null") {
		t.Error("lifecycle columns must stay nullable so existing rows remain live")
	}
	if !strings.Contains(down, "delete from model_route_rules where archived_at is not null") {
		t.Error("down migration must drop archived rows before restoring the unconditional unique index")
	}
	if !strings.Contains(down, "create unique index model_route_rules_scope_position") {
		t.Error("down migration must restore the unconditional route-position index")
	}
}
