package store

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"os"
	"testing"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/auth"
	"github.com/google/uuid"
)

func TestSystemAPIKeyStoreIntegration(t *testing.T) {
	dsn := os.Getenv("TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("TEST_DATABASE_URL not set")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	repo, e := Open(ctx, dsn)
	if e != nil {
		t.Fatal(e)
	}
	defer repo.Close()
	for _, statement := range []string{
		"delete from system_api_keys",
		"delete from audit_events",
		"delete from auth_settings",
		"delete from admin_users",
	} {
		if _, e = repo.Pool.Exec(ctx, statement); e != nil {
			t.Fatalf("clean state with %q: %v", statement, e)
		}
	}
	if e = repo.Bootstrap(ctx, "admin", "password"); e != nil {
		t.Fatal(e)
	}
	admin, e := repo.AdminByUsername(ctx, "admin")
	if e != nil {
		t.Fatal(e)
	}
	hash := sha256.Sum256([]byte("system-key-plaintext"))
	key := SystemAPIKey{
		ID:        uuid.NewString(),
		AdminID:   admin.ID,
		Name:      "integration-key",
		Scopes:    []string{"upstreams:read", "models:fetch"},
		Hash:      hash[:],
		Plaintext: "system-key-plaintext",
	}
	audit := Audit{Actor: "integration", Action: "system_api_key.create", Payload: json.RawMessage(`{}`)}
	saved, e := repo.SaveSystemAPIKey(ctx, key, true, audit)
	if e != nil {
		t.Fatal(e)
	}
	if saved.ID != key.ID || saved.Plaintext != key.Plaintext || !bytes.Equal(saved.Hash, hash[:]) {
		t.Fatalf("saved key = %+v", saved)
	}

	found, e := repo.SystemAPIKeyByHash(ctx, hash[:])
	if e != nil || found.ID != key.ID || !bytes.Equal(found.Hash, hash[:]) {
		t.Fatalf("hash lookup = %+v %v", found, e)
	}
	if e = repo.TouchSystemAPIKey(ctx, key.ID); e != nil {
		t.Fatal(e)
	}
	if found, e = repo.SystemAPIKeyByHash(ctx, hash[:]); e != nil || found.LastUsed == nil {
		t.Fatalf("last used = %+v %v", found, e)
	}
	rows, e := repo.SystemAPIKeys(ctx)
	if e != nil || len(rows) != 1 || rows[0].ID != key.ID || !bytes.Equal(rows[0].Hash, hash[:]) {
		t.Fatalf("list = %+v %v", rows, e)
	}

	if e = repo.RevokeSystemAPIKey(ctx, key.ID, audit); e != nil {
		t.Fatal(e)
	}
	if _, e = repo.SystemAPIKeyByHash(ctx, hash[:]); !errors.Is(e, ErrNotFound) {
		t.Fatalf("revoked lookup = %v", e)
	}
	if rows, e = repo.SystemAPIKeys(ctx); e != nil || len(rows) != 1 || rows[0].Revoked == nil {
		t.Fatalf("revoked list = %+v %v", rows, e)
	}
	if e = repo.RevokeSystemAPIKey(ctx, uuid.NewString(), audit); !errors.Is(e, ErrNotFound) {
		t.Fatalf("missing revoke = %v", e)
	}
}

func TestUpstreamSourceStoreIntegration(t *testing.T) {
	dsn := os.Getenv("TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("TEST_DATABASE_URL not set")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	repo, e := Open(ctx, dsn)
	if e != nil {
		t.Fatal(e)
	}
	defer repo.Close()
	name := "hub-source-" + uuid.NewString()[:8]
	defer func() {
		_, _ = repo.Pool.Exec(context.Background(), "delete from upstreams where name like $1", name+"%")
	}()
	ciphertext, nonce, e := auth.Encrypt(make([]byte, 32), "hub-secret")
	if e != nil {
		t.Fatal(e)
	}
	hubKeyID := "hub-key-" + uuid.NewString()[:8]
	hubKeyName := "token-ne/integration"
	projectID := "project-1"
	upstream := Upstream{
		Name:       name,
		Kind:       "api_key",
		BaseURL:    "https://hub.linux.do",
		AuthStyle:  "bearer",
		Hint:       "1234",
		Enabled:    true,
		Connect:    10000,
		FirstByte:  90000,
		Idle:       300000,
		Ciphertext: ciphertext,
		Nonce:      nonce,
		Source: UpstreamSource{
			Type:         "hub_companion",
			HubKeyID:     &hubKeyID,
			HubKeyName:   &hubKeyName,
			HubProjectID: &projectID,
			HubModelIDs:  []string{"gpt-4o"},
		},
	}
	created, e := repo.SaveUpstream(ctx, upstream, true, Audit{Action: "test", Payload: json.RawMessage(`{}`)}, true)
	if e != nil {
		t.Fatal(e)
	}
	if created.Source.Type != "hub_companion" || created.Source.HubKeyID == nil || *created.Source.HubKeyID != hubKeyID {
		t.Fatalf("source did not round-trip: %+v", created.Source)
	}
	loaded, e := repo.Upstream(ctx, created.ID)
	if e != nil || loaded.Source.HubKeyID == nil || *loaded.Source.HubKeyID != hubKeyID {
		t.Fatalf("loaded source = %+v %v", loaded.Source, e)
	}
	second := upstream
	second.Name = name + "-second"
	if _, e = repo.SaveUpstream(ctx, second, true, Audit{Action: "test", Payload: json.RawMessage(`{}`)}, true); e == nil {
		t.Fatal("duplicate hub_key_id was accepted")
	}
	var field *FieldError
	if !errors.As(e, &field) || field.Path != "source.hub_key_id" {
		t.Fatalf("duplicate source error = %v", e)
	}
}
