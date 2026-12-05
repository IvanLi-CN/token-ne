package store

import (
	"context"
	"crypto/sha256"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

func cleanAdminState(t *testing.T, ctx context.Context, s *Store) {
	t.Helper()
	for _, statement := range []string{
		"delete from auth_flows",
		"delete from admin_oidc_identities",
		"delete from auth_settings",
		"delete from system_api_keys",
		"delete from admin_users",
	} {
		if _, err := s.Pool.Exec(ctx, statement); err != nil {
			t.Fatalf("clean admin state with %q: %v", statement, err)
		}
	}
}

func insertAdmin(t *testing.T, ctx context.Context, s *Store, id, username, hash string) {
	t.Helper()
	if _, err := s.Pool.Exec(ctx, `
insert into admin_users(id,username,password_hash,session_version) values($1,$2,$3,1)`, id, username, hash); err != nil {
		t.Fatal(err)
	}
}

func insertSystemKey(t *testing.T, ctx context.Context, s *Store, id, adminID string) {
	t.Helper()
	hash := sha256.Sum256([]byte(id))
	if _, err := s.Pool.Exec(ctx, `
insert into system_api_keys(id,admin_id,name,token_sha256,scopes) values($1,$2,'key',$3,'{upstreams:write}')`,
		id, adminID, hash[:]); err != nil {
		t.Fatal(err)
	}
}

func insertAuthFlow(t *testing.T, ctx context.Context, s *Store, id, adminID string, consumed bool) {
	t.Helper()
	state := sha256.Sum256([]byte(id))
	var consumedAt *time.Time
	if consumed {
		now := time.Now().UTC()
		consumedAt = &now
	}
	if _, err := s.Pool.Exec(ctx, `
insert into auth_flows(id,state_hash,nonce,pkce_verifier_ciphertext,pkce_verifier_nonce,mode,admin_id,expires_at,consumed_at)
values($1,$2,'nonce',$3,$4,'bind',$5,now()+interval '5 minutes',$6)`,
		id, state[:], []byte("cipher"), make([]byte, 12), adminID, consumedAt); err != nil {
		t.Fatal(err)
	}
}

func adminCount(t *testing.T, ctx context.Context, s *Store, table, column, id string) int {
	t.Helper()
	var count int
	if err := s.Pool.QueryRow(ctx, "select count(*) from "+table+" where "+column+"=$1", id).Scan(&count); err != nil {
		t.Fatalf("count %s: %v", table, err)
	}
	return count
}

// TestAdminArchiveRestorePurgeIntegration covers the last-admin guard, session
// invalidation, key revocation, OIDC preservation, auth-flow invalidation, the
// idempotent archive, restore without key revival, purge with updated_by
// clearing and the surviving audit snapshots.
func TestAdminArchiveRestorePurgeIntegration(t *testing.T) {
	ctx, s := archiveTestStore(t)
	suffix := uuid.NewString()[:8]
	cleanAdminState(t, ctx, s)
	targetID, keeperID := uuid.NewString(), uuid.NewString()
	targetName, keeperName := "arc-admin-"+suffix, "arc-keeper-"+suffix
	passwordHash := "secret-hash-" + suffix
	archivedBootName := "arc-boot-archived-" + suffix
	bootName := "arc-boot-" + suffix
	keyID, flowID, consumedFlowID := uuid.NewString(), uuid.NewString(), uuid.NewString()
	purgeKeyID, purgeFlowID := uuid.NewString(), uuid.NewString()
	t.Cleanup(func() {
		cleanupCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		cleanAdminState(t, cleanupCtx, s)
		_, _ = s.Pool.Exec(cleanupCtx, "delete from audit_events where target_id=any($1::text[])",
			[]string{targetID, keeperID})
	})

	// Bootstrap counts only live administrators: an archived row must not stop
	// the break-glass account from being created.
	insertAdmin(t, ctx, s, uuid.NewString(), archivedBootName, "hash")
	if _, err := s.Pool.Exec(ctx, "update admin_users set archived_at=now() where username=$1", archivedBootName); err != nil {
		t.Fatal(err)
	}
	if err := s.Bootstrap(ctx, bootName, "password"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.AdminByUsername(ctx, bootName); err != nil {
		t.Fatalf("bootstrap did not create a live admin: %v", err)
	}
	if boot, err := s.AdminByUsernameIncludingArchived(ctx, archivedBootName); err != nil || boot.ArchivedAt == nil {
		t.Fatalf("archived bootstrap row = %+v %v", boot, err)
	}
	cleanAdminState(t, ctx, s)

	insertAdmin(t, ctx, s, targetID, targetName, passwordHash)
	audit := func(action string) Audit {
		return Audit{ID: uuid.NewString(), Actor: "cli", Action: action, TargetType: "admin", TargetID: &targetID}
	}
	// The last live administrator cannot be archived.
	_, err := s.ArchiveAdmin(ctx, targetID, ptr("last"), audit("admin.archive"))
	var field *FieldError
	if !errors.Is(err, ErrConflict) || !errors.As(err, &field) || field.Path != "admin" {
		t.Fatalf("last admin archive = %v, want admin conflict", err)
	}

	insertAdmin(t, ctx, s, keeperID, keeperName, "hash")
	insertSystemKey(t, ctx, s, keyID, targetID)
	if _, err := s.Pool.Exec(ctx, `
insert into admin_oidc_identities(admin_id,issuer,subject) values($1,$2,$3)`,
		targetID, "https://id.example", "subject-"+suffix); err != nil {
		t.Fatal(err)
	}
	insertAuthFlow(t, ctx, s, flowID, targetID, false)
	insertAuthFlow(t, ctx, s, consumedFlowID, targetID, true)
	before, err := s.AdminByID(ctx, targetID)
	if err != nil {
		t.Fatal(err)
	}

	archived, err := s.ArchiveAdmin(ctx, targetID, ptr("left"), audit("admin.archive"))
	if err != nil {
		t.Fatal(err)
	}
	if archived.ArchivedAt == nil || archived.ArchivedBy == nil || *archived.ArchivedBy != "cli" ||
		archived.ArchiveReason == nil || *archived.ArchiveReason != "left" ||
		archived.SessionVersion != before.SessionVersion+1 {
		t.Fatalf("archived admin = %+v", archived)
	}
	if _, err := s.AdminByUsername(ctx, targetName); !errors.Is(err, ErrNotFound) {
		t.Fatalf("archived login = %v, want not found", err)
	}
	if _, err := s.AdminByID(ctx, targetID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("archived session = %v, want not found", err)
	}
	if got, err := s.AdminByUsernameIncludingArchived(ctx, targetName); err != nil || got.ArchivedAt == nil {
		t.Fatalf("archived admin read = %+v %v", got, err)
	}
	if adminCount(t, ctx, s, "system_api_keys", "admin_id", targetID) != 1 {
		t.Fatal("archive deleted a system key")
	}
	var revoked *time.Time
	if err := s.Pool.QueryRow(ctx, "select revoked_at from system_api_keys where id=$1", keyID).Scan(&revoked); err != nil || revoked == nil {
		t.Fatalf("system key revoked_at = %v %v", revoked, err)
	}
	if adminCount(t, ctx, s, "auth_flows", "admin_id", targetID) != 1 {
		t.Fatal("archive must keep consumed flows")
	}
	var unfinished int
	if err := s.Pool.QueryRow(ctx, "select count(*) from auth_flows where admin_id=$1 and consumed_at is null", targetID).Scan(&unfinished); err != nil || unfinished != 0 {
		t.Fatalf("unfinished flows = %d %v", unfinished, err)
	}
	if adminCount(t, ctx, s, "admin_oidc_identities", "admin_id", targetID) != 1 {
		t.Fatal("archive deleted the OIDC identity")
	}
	var payload string
	if err := s.Pool.QueryRow(ctx, `
select payload::text from audit_events where target_id=$1 and action='admin.archive'
order by created_at desc,id desc limit 1`, targetID).Scan(&payload); err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{targetName, `"reason": "left"`, `"revoked_key_count": 1`, `"invalidated_flow_count": 1`, `"before"`} {
		if !strings.Contains(payload, want) {
			t.Fatalf("archive audit payload missing %q: %s", want, payload)
		}
	}
	if strings.Contains(payload, passwordHash) {
		t.Fatalf("archive audit leaked the password hash: %s", payload)
	}

	// Repeated archive is idempotent: it keeps the first timestamp and version.
	again, err := s.ArchiveAdmin(ctx, targetID, ptr("again"), audit("admin.archive"))
	if err != nil {
		t.Fatal(err)
	}
	if again.ArchivedAt == nil || !again.ArchivedAt.Equal(*archived.ArchivedAt) || again.SessionVersion != archived.SessionVersion {
		t.Fatalf("repeated archive = %+v", again)
	}

	restored, err := s.RestoreAdmin(ctx, targetID, ptr("back"), audit("admin.restore"))
	if err != nil {
		t.Fatal(err)
	}
	if restored.ArchivedAt != nil || restored.ArchivedBy != nil || restored.ArchiveReason != nil {
		t.Fatalf("restored admin = %+v", restored)
	}
	if _, err := s.AdminByUsername(ctx, targetName); err != nil {
		t.Fatalf("restored login: %v", err)
	}
	if err := s.Pool.QueryRow(ctx, "select revoked_at from system_api_keys where id=$1", keyID).Scan(&revoked); err != nil || revoked == nil {
		t.Fatalf("restore revived a revoked key: %v %v", revoked, err)
	}
	if _, err := s.RestoreAdmin(ctx, targetID, nil, audit("admin.restore")); !errors.Is(err, ErrConflict) {
		t.Fatalf("restore live admin = %v, want conflict", err)
	}
	if err := s.PurgeAdmin(ctx, keeperID, nil, audit("admin.purge")); !errors.Is(err, ErrConflict) {
		t.Fatalf("purge live admin = %v, want conflict", err)
	}

	// Archive again, then leave the rows purge must remove explicitly.
	if _, err := s.ArchiveAdmin(ctx, targetID, nil, audit("admin.archive")); err != nil {
		t.Fatal(err)
	}
	insertSystemKey(t, ctx, s, purgeKeyID, targetID)
	insertAuthFlow(t, ctx, s, purgeFlowID, targetID, true)
	if _, err := s.Pool.Exec(ctx, "insert into auth_settings(singleton,updated_by) values(true,$1)", targetID); err != nil {
		t.Fatal(err)
	}
	if err := s.PurgeAdmin(ctx, targetID, ptr("cleanup"), audit("admin.purge")); err != nil {
		t.Fatal(err)
	}
	if adminCount(t, ctx, s, "admin_users", "id", targetID) != 0 {
		t.Fatal("purge left the administrator row")
	}
	for _, table := range []string{"system_api_keys", "admin_oidc_identities", "auth_flows"} {
		if adminCount(t, ctx, s, table, "admin_id", targetID) != 0 {
			t.Fatalf("purge left %s rows", table)
		}
	}
	var updatedBy *string
	if err := s.Pool.QueryRow(ctx, "select updated_by::text from auth_settings where singleton").Scan(&updatedBy); err != nil || updatedBy != nil {
		t.Fatalf("auth_settings.updated_by = %v %v", updatedBy, err)
	}
	if _, err := s.AdminByUsernameIncludingArchived(ctx, targetName); !errors.Is(err, ErrNotFound) {
		t.Fatalf("purged admin read = %v, want not found", err)
	}
	if err := s.Pool.QueryRow(ctx, `
select payload::text from audit_events where target_id=$1 and action='admin.purge'
order by created_at desc,id desc limit 1`, targetID).Scan(&payload); err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{targetName, `"reason": "cleanup"`, `"archived_at"`} {
		if !strings.Contains(payload, want) {
			t.Fatalf("purge audit payload missing %q: %s", want, payload)
		}
	}
	if strings.Contains(payload, passwordHash) {
		t.Fatalf("purge audit leaked the password hash: %s", payload)
	}
}
