package main

import (
	"testing"

	"github.com/IvanLi-CN/token-ne/server/internal/config"
)

func TestParseAdminActionArgs(t *testing.T) {
	for _, tc := range []struct {
		name     string
		action   string
		args     []string
		username string
		reason   string
		wantErr  bool
	}{
		{name: "username first", action: "archive", args: []string{"alice", "--confirm", "alice", "--reason", "left"}, username: "alice", reason: "left"},
		{name: "flags first", action: "restore", args: []string{"--confirm", "alice", "--reason", "back", "alice"}, username: "alice", reason: "back"},
		{name: "equals form", action: "purge", args: []string{"alice", "--confirm=alice", "--reason=cleanup"}, username: "alice", reason: "cleanup"},
		{name: "no reason", action: "archive", args: []string{"alice", "--confirm", "alice"}, username: "alice"},
		{name: "missing confirm", action: "archive", args: []string{"alice"}, wantErr: true},
		{name: "mismatched confirm", action: "archive", args: []string{"alice", "--confirm", "bob"}, wantErr: true},
		{name: "missing username", action: "archive", args: []string{"--confirm", "alice"}, wantErr: true},
		{name: "duplicate username", action: "archive", args: []string{"alice", "bob", "--confirm", "alice"}, wantErr: true},
		{name: "unknown option", action: "archive", args: []string{"alice", "--confirm", "alice", "--force"}, wantErr: true},
		{name: "missing confirm value", action: "archive", args: []string{"alice", "--confirm"}, wantErr: true},
		{name: "missing reason value", action: "archive", args: []string{"alice", "--confirm", "alice", "--reason"}, wantErr: true},
		{name: "unknown action", action: "delete", args: []string{"alice", "--confirm", "alice"}, wantErr: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := parseAdminActionArgs(tc.action, tc.args)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("parse %q: want error, got %+v", tc.args, got)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if got.action != tc.action || got.username != tc.username {
				t.Fatalf("parse = %+v, want action %q username %q", got, tc.action, tc.username)
			}
			if tc.reason == "" && got.reason != nil {
				t.Fatalf("reason = %q, want nil", *got.reason)
			}
			if tc.reason != "" && (got.reason == nil || *got.reason != tc.reason) {
				t.Fatalf("reason = %v, want %q", got.reason, tc.reason)
			}
		})
	}
}

func TestParseRetentionArgs(t *testing.T) {
	for _, tc := range []struct {
		name       string
		args       []string
		batch      int
		maxBatches int
		wantErr    bool
	}{
		{name: "defaults", batch: 1000, maxBatches: 10},
		{name: "explicit", args: []string{"--batch", "250", "--max-batches", "3"}, batch: 250, maxBatches: 3},
		{name: "equals form", args: []string{"--batch=100", "--max-batches=2"}, batch: 100, maxBatches: 2},
		{name: "batch low", args: []string{"--batch", "0"}, wantErr: true},
		{name: "batch high", args: []string{"--batch", "10001"}, wantErr: true},
		{name: "max batches low", args: []string{"--max-batches", "0"}, wantErr: true},
		{name: "positional", args: []string{"extra"}, wantErr: true},
		{name: "unknown flag", args: []string{"--force"}, wantErr: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			batch, maxBatches, err := parseRetentionArgs(tc.args)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("parse %q: want error, got batch=%d max=%d", tc.args, batch, maxBatches)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if batch != tc.batch || maxBatches != tc.maxBatches {
				t.Fatalf("parse = %d/%d, want %d/%d", batch, maxBatches, tc.batch, tc.maxBatches)
			}
		})
	}
}

func TestLoadForAdminCLIRequiresOnlyDatabaseURL(t *testing.T) {
	t.Setenv("DATABASE_URL", "postgres://token:token@127.0.0.1:5432/token_ne")
	t.Setenv("ADMIN_USERNAME", "")
	t.Setenv("ADMIN_PASSWORD", "")
	t.Setenv("MASTER_KEY", "")
	cfg, err := config.LoadForAdminCLI()
	if err != nil {
		t.Fatalf("database-only load: %v", err)
	}
	if cfg.DatabaseURL == "" {
		t.Fatal("database URL missing")
	}
	t.Setenv("DATABASE_URL", "")
	if _, err := config.LoadForAdminCLI(); err == nil {
		t.Fatal("empty DATABASE_URL must fail")
	}
}

func TestLoadForAdminCLIIgnoresRetentionEnv(t *testing.T) {
	t.Setenv("DATABASE_URL", "postgres://token:token@127.0.0.1:5432/token_ne")
	t.Setenv("USAGE_RETENTION_DAYS", "not-a-number")
	if _, err := config.LoadForAdminCLI(); err != nil {
		t.Fatalf("admin loader must ignore retention env: %v", err)
	}
	if _, err := config.LoadForRetentionCLI(); err == nil {
		t.Fatal("retention loader must reject malformed retention env")
	}
}
