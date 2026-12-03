package store

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/jackc/pgx/v5"
)

// FeatureStates returns every persisted feature override. A key absent from the
// map has never been stored, so callers apply the compiled default.
func (s *Store) FeatureStates(ctx context.Context) (map[string]FeatureState, error) {
	rows, err := s.Pool.Query(ctx, `select key,value,revision,updated_at,updated_by from feature_states`)
	if err != nil {
		return nil, normalize(err)
	}
	defer rows.Close()
	out := make(map[string]FeatureState)
	for rows.Next() {
		var state FeatureState
		if err = rows.Scan(&state.Key, &state.Value, &state.Revision, &state.UpdatedAt, &state.UpdatedBy); err != nil {
			return nil, normalize(err)
		}
		out[state.Key] = state
	}
	return out, normalize(rows.Err())
}

// SeedFeatureState stores a default only when the key has never been stored. It
// is used once for the legacy deployment switches and never overwrites a value.
func (s *Store) SeedFeatureState(ctx context.Context, key string, value json.RawMessage) error {
	_, err := s.Pool.Exec(ctx, `
insert into feature_states(key,value,revision)
values($1,$2::jsonb,1)
on conflict(key) do nothing`, key, string(value))
	return normalize(err)
}

// SetFeatureState stores one feature and its audit in a single transaction.
// expectedRevision 0 means the key has never been stored; any other value must
// match the current revision. A stale revision returns ErrConflict.
func (s *Store) SetFeatureState(ctx context.Context, key string, value json.RawMessage, expectedRevision int64, updatedBy string, a Audit) (FeatureState, error) {
	var state FeatureState
	err := s.mutate(ctx, a, func(tx pgx.Tx) error {
		var row pgx.Row
		if expectedRevision == 0 {
			// Revision 0 means "create only": an existing row is a conflict.
			row = tx.QueryRow(ctx, `
insert into feature_states(key,value,revision,updated_at,updated_by)
values($1,$2::jsonb,1,now(),nullif($3,''))
on conflict(key) do nothing
returning key,value,revision,updated_at,updated_by`, key, string(value), updatedBy)
		} else {
			// A non-zero revision is an update path. The previous insert-select form
			// never produced an input row here, so the ON CONFLICT update was dead.
			row = tx.QueryRow(ctx, `
update feature_states
set value=$2::jsonb,
    revision=feature_states.revision+1,
    updated_at=now(),
    updated_by=nullif($3,'')
where key=$1 and feature_states.revision=$4
returning key,value,revision,updated_at,updated_by`, key, string(value), updatedBy, expectedRevision)
		}
		if err := row.Scan(&state.Key, &state.Value, &state.Revision, &state.UpdatedAt, &state.UpdatedBy); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return ErrConflict
			}
			return err
		}
		return nil
	})
	return state, err
}
