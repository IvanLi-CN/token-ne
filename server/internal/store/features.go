package store

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
)

// FeatureStates returns every persisted feature override. A key absent from the
// map has never been stored, so callers apply the compiled default.
func (s *Store) FeatureStates(ctx context.Context) (map[string]FeatureState, error) {
	rows, err := s.Pool.Query(ctx, `select key,enabled,revision,updated_at,updated_by from feature_states`)
	if err != nil {
		return nil, normalize(err)
	}
	defer rows.Close()
	out := make(map[string]FeatureState)
	for rows.Next() {
		var state FeatureState
		if err = rows.Scan(&state.Key, &state.Enabled, &state.Revision, &state.UpdatedAt, &state.UpdatedBy); err != nil {
			return nil, normalize(err)
		}
		out[state.Key] = state
	}
	return out, normalize(rows.Err())
}

// SetFeatureState stores one feature and its audit in a single transaction.
// expectedRevision 0 means the key has never been stored; any other value must
// match the current revision. A stale revision returns ErrConflict.
func (s *Store) SetFeatureState(ctx context.Context, key string, enabled bool, expectedRevision int64, updatedBy string, a Audit) (FeatureState, error) {
	var state FeatureState
	err := s.mutate(ctx, a, func(tx pgx.Tx) error {
		row := tx.QueryRow(ctx, `
insert into feature_states(key,enabled,revision,updated_at,updated_by)
select $1,$2,1,now(),nullif($3,'')
where $4=0
on conflict(key) do update
set enabled=excluded.enabled,
    revision=feature_states.revision+1,
    updated_at=now(),
    updated_by=excluded.updated_by
where feature_states.revision=$4
returning key,enabled,revision,updated_at,updated_by`, key, enabled, updatedBy, expectedRevision)
		if err := row.Scan(&state.Key, &state.Enabled, &state.Revision, &state.UpdatedAt, &state.UpdatedBy); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return ErrConflict
			}
			return err
		}
		return nil
	})
	return state, err
}
