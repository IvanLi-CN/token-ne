package store

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
)

const adminColumns = "id::text,username,password_hash,session_version,archived_at,archived_by,archive_reason"

func scanAdmin(row pgx.Row) (Admin, error) {
	var a Admin
	e := row.Scan(&a.ID, &a.Username, &a.PasswordHash, &a.SessionVersion, &a.ArchivedAt, &a.ArchivedBy, &a.ArchiveReason)
	return a, normalize(e)
}

// AdminByUsername is the login and session read: an archived administrator is
// indistinguishable from a missing one, so archived accounts cannot sign in.
func (s *Store) AdminByUsername(ctx context.Context, v string) (Admin, error) {
	return scanAdmin(s.Pool.QueryRow(ctx, "select "+adminColumns+" from admin_users where username=$1 and archived_at is null", v))
}

// AdminByID validates an existing session and a system API key's owner. An
// archived administrator fails closed for both.
func (s *Store) AdminByID(ctx context.Context, v string) (Admin, error) {
	return scanAdmin(s.Pool.QueryRow(ctx, "select "+adminColumns+" from admin_users where id=$1 and archived_at is null", v))
}

// AdminByUsernameIncludingArchived is the CLI read used by archive, restore and
// purge. Default reads never return an archived administrator.
func (s *Store) AdminByUsernameIncludingArchived(ctx context.Context, v string) (Admin, error) {
	return scanAdmin(s.Pool.QueryRow(ctx, "select "+adminColumns+" from admin_users where username=$1", v))
}

func adminInTx(ctx context.Context, tx pgx.Tx, id string) (Admin, error) {
	return scanAdmin(tx.QueryRow(ctx, "select "+adminColumns+" from admin_users where id=$1 for update", id))
}

type adminAuditSnapshot struct {
	ID             string     `json:"id"`
	Username       string     `json:"username"`
	SessionVersion int        `json:"session_version"`
	ArchivedAt     *time.Time `json:"archived_at,omitempty"`
	ArchivedBy     *string    `json:"archived_by,omitempty"`
	ArchiveReason  *string    `json:"archive_reason,omitempty"`
}

// adminActionPayload is the stable audit snapshot shared by archive, restore and
// purge. The password hash is never copied into the payload.
func adminActionPayload(reason *string, before Admin, extra map[string]any) json.RawMessage {
	payload := map[string]any{
		"id":       before.ID,
		"username": before.Username,
		"before": adminAuditSnapshot{
			ID: before.ID, Username: before.Username, SessionVersion: before.SessionVersion,
			ArchivedAt: before.ArchivedAt, ArchivedBy: before.ArchivedBy, ArchiveReason: before.ArchiveReason,
		},
	}
	if reason != nil {
		payload["reason"] = *reason
	}
	for k, v := range extra {
		payload[k] = v
	}
	raw, _ := json.Marshal(payload)
	return raw
}

// ArchiveAdmin writes the archive fields, invalidates every session of the
// administrator, revokes that administrator's system API keys and deletes its
// unfinished auth flows. OIDC identities stay so a later restore keeps the
// external identity. Repeating the call is idempotent, and the last live
// administrator cannot be archived.
func (s *Store) ArchiveAdmin(ctx context.Context, id string, reason *string, a Audit) (Admin, error) {
	var out Admin
	e := s.mutateWithAudit(ctx, &a, func(tx pgx.Tx) error {
		// Serialize with Bootstrap and other archive calls so two concurrent
		// requests cannot both observe two live administrators.
		if _, e := tx.Exec(ctx, "select pg_advisory_xact_lock(735104)"); e != nil {
			return e
		}
		before, e := adminInTx(ctx, tx, id)
		if e != nil {
			return e
		}
		if before.ArchivedAt != nil {
			out = before
			a.Payload = adminActionPayload(reason, before, map[string]any{
				"revoked_key_count": 0, "invalidated_flow_count": 0,
			})
			return nil
		}
		var live int
		if e = tx.QueryRow(ctx, "select count(*) from admin_users where archived_at is null").Scan(&live); e != nil {
			return normalize(e)
		}
		if live <= 1 {
			return &FieldError{Path: "admin", Reason: "cannot archive the last active administrator", Kind: ErrConflict}
		}
		if _, e = tx.Exec(ctx, `
update admin_users
set archived_at=now(),archived_by=$2,archive_reason=$3,session_version=session_version+1,updated_at=now()
where id=$1`, id, a.Actor, reason); e != nil {
			return normalize(e)
		}
		keys, e := tx.Exec(ctx, `
update system_api_keys set revoked_at=coalesce(revoked_at,now())
where admin_id=$1 and revoked_at is null`, id)
		if e != nil {
			return normalize(e)
		}
		flows, e := tx.Exec(ctx, "delete from auth_flows where admin_id=$1 and consumed_at is null", id)
		if e != nil {
			return normalize(e)
		}
		out, e = adminInTx(ctx, tx, id)
		if e != nil {
			return e
		}
		a.Payload = adminActionPayload(reason, before, map[string]any{
			"revoked_key_count": keys.RowsAffected(), "invalidated_flow_count": flows.RowsAffected(),
		})
		return nil
	})
	return out, e
}

// RestoreAdmin clears only the archive fields. An active row is a conflict and
// a missing row is not found. Revoked system API keys and deleted auth flows
// stay gone; the OIDC identity is untouched.
func (s *Store) RestoreAdmin(ctx context.Context, id string, reason *string, a Audit) (Admin, error) {
	var out Admin
	e := s.mutateWithAudit(ctx, &a, func(tx pgx.Tx) error {
		before, e := adminInTx(ctx, tx, id)
		if e != nil {
			return e
		}
		if before.ArchivedAt == nil {
			return ErrConflict
		}
		a.Payload = adminActionPayload(reason, before, nil)
		out, e = scanAdmin(tx.QueryRow(ctx, `
update admin_users set archived_at=null,archived_by=null,archive_reason=null,updated_at=now()
where id=$1 returning `+adminColumns, id))
		return e
	})
	return out, e
}

// PurgeAdmin permanently deletes an archived administrator. Every owned row is
// removed explicitly, auth_settings.updated_by is cleared first, and audit
// events survive because they carry no cascading foreign key.
func (s *Store) PurgeAdmin(ctx context.Context, id string, reason *string, a Audit) error {
	return s.mutateWithAudit(ctx, &a, func(tx pgx.Tx) error {
		before, e := adminInTx(ctx, tx, id)
		if e != nil {
			return e
		}
		if before.ArchivedAt == nil {
			return ErrConflict
		}
		a.Payload = adminActionPayload(reason, before, nil)
		if _, e = tx.Exec(ctx, "update auth_settings set updated_by=null where updated_by=$1", id); e != nil {
			return normalize(e)
		}
		for _, q := range []string{
			"delete from system_api_keys where admin_id=$1",
			"delete from admin_oidc_identities where admin_id=$1",
			"delete from auth_flows where admin_id=$1",
		} {
			if _, e = tx.Exec(ctx, q, id); e != nil {
				return normalize(e)
			}
		}
		tag, e := tx.Exec(ctx, "delete from admin_users where id=$1 and archived_at is not null", id)
		if e == nil && tag.RowsAffected() == 0 {
			return ErrNotFound
		}
		if errors.Is(normalize(e), ErrReference) {
			return ErrConflict
		}
		return e
	})
}
