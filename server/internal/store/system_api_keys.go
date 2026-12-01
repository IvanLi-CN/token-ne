package store

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"
)

const systemAPIKeyColumns = "id::text,admin_id::text,name,scopes,created_at,last_used_at,revoked_at,token_sha256"

func scanSystemAPIKey(row pgx.Row) (SystemAPIKey, error) {
	var k SystemAPIKey
	e := row.Scan(&k.ID, &k.AdminID, &k.Name, &k.Scopes, &k.Created, &k.LastUsed, &k.Revoked, &k.Hash)
	return k, normalize(e)
}

func (s *Store) SystemAPIKeys(ctx context.Context) ([]SystemAPIKey, error) {
	rows, e := s.Pool.Query(ctx, "select "+systemAPIKeyColumns+" from system_api_keys order by created_at desc,id desc")
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	out := []SystemAPIKey{}
	for rows.Next() {
		k, e := scanSystemAPIKey(rows)
		if e != nil {
			return nil, e
		}
		out = append(out, k)
	}
	return out, rows.Err()
}

func (s *Store) SystemAPIKeyByHash(ctx context.Context, hash []byte) (SystemAPIKey, error) {
	return scanSystemAPIKey(s.Pool.QueryRow(ctx, "select "+systemAPIKeyColumns+" from system_api_keys where token_sha256=$1 and revoked_at is null", hash))
}

func (s *Store) SaveSystemAPIKey(ctx context.Context, k SystemAPIKey, create bool, a Audit) (SystemAPIKey, error) {
	plain := k.Plaintext
	e := s.mutate(ctx, a, func(tx pgx.Tx) error {
		if !create {
			return ErrConflict
		}
		var err error
		k, err = scanSystemAPIKey(tx.QueryRow(ctx, "insert into system_api_keys(id,admin_id,name,token_sha256,scopes) values($1,$2,$3,$4,$5) returning "+systemAPIKeyColumns, k.ID, k.AdminID, k.Name, k.Hash, k.Scopes))
		return err
	})
	k.Plaintext = plain
	return k, e
}

func (s *Store) RevokeSystemAPIKey(ctx context.Context, id string, a Audit) error {
	return s.mutate(ctx, a, func(tx pgx.Tx) error {
		tag, e := tx.Exec(ctx, "update system_api_keys set revoked_at=coalesce(revoked_at,now()) where id=$1", id)
		if e == nil && tag.RowsAffected() == 0 {
			return ErrNotFound
		}
		return e
	})
}

func (s *Store) TouchSystemAPIKey(ctx context.Context, id string) error {
	_, e := s.Pool.Exec(ctx, "update system_api_keys set last_used_at=$2 where id=$1", id, time.Now().UTC())
	return e
}
