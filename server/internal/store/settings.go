package store

import (
	"context"
	"fmt"

	"github.com/jackc/pgx/v5"
)

const (
	streamUsageInjectionKey        = "stream_usage_injection"
	requestCompressionAlgorithmKey = "default_request_compression_algorithm"
	requestCompressionLevelKey     = "default_request_compression_level"
)

// Request compression policy vocabulary (docs/specs/http-compression/SPEC.md).
// The algorithm names are the snapshot/usage values; `follow` is only ever a
// configured request policy, never an actual Content-Encoding.
const (
	RequestCompressionFollow   = "follow"
	RequestCompressionIdentity = "identity"
	RequestCompressionGzip     = "gzip"
	RequestCompressionDeflate  = "deflate"
	RequestCompressionZstd     = "zstd"

	RequestCompressionFast     = "fast"
	RequestCompressionBalanced = "balanced"
	RequestCompressionBest     = "best"
)

// RequestCompressionDefaults is the global policy every upstream without its
// own override inherits. The snapshot builder resolves it into each upstream,
// so a core never reads the global row or guesses the inheritance rule.
type RequestCompressionDefaults struct {
	Algorithm string `json:"default_request_compression_algorithm"`
	Level     string `json:"default_request_compression_level"`
}

func DefaultRequestCompressionDefaults() RequestCompressionDefaults {
	return RequestCompressionDefaults{Algorithm: RequestCompressionIdentity, Level: RequestCompressionBalanced}
}

func ValidRequestCompressionAlgorithm(v string) bool {
	switch v {
	case RequestCompressionFollow, RequestCompressionIdentity, RequestCompressionGzip, RequestCompressionDeflate, RequestCompressionZstd:
		return true
	}
	return false
}

func ValidRequestCompressionLevel(v string) bool {
	switch v {
	case RequestCompressionFast, RequestCompressionBalanced, RequestCompressionBest:
		return true
	}
	return false
}

type settingsQueryer interface {
	Query(context.Context, string, ...any) (pgx.Rows, error)
}

// requestCompressionDefaults reads both global rows from one query handle.
// Absent rows keep the contract defaults, so a deployment that never changed
// the settings publishes identity + balanced.
func requestCompressionDefaults(ctx context.Context, q settingsQueryer) (RequestCompressionDefaults, error) {
	out := DefaultRequestCompressionDefaults()
	rows, err := q.Query(ctx, `select key, value #>> '{}' from system_state where key = any($1::text[])`, []string{requestCompressionAlgorithmKey, requestCompressionLevelKey})
	if err != nil {
		return out, err
	}
	defer rows.Close()
	for rows.Next() {
		var key, value string
		if err = rows.Scan(&key, &value); err != nil {
			return out, err
		}
		switch key {
		case requestCompressionAlgorithmKey:
			if !ValidRequestCompressionAlgorithm(value) {
				return out, fmt.Errorf("invalid stored %s %q", key, value)
			}
			out.Algorithm = value
		case requestCompressionLevelKey:
			if !ValidRequestCompressionLevel(value) {
				return out, fmt.Errorf("invalid stored %s %q", key, value)
			}
			out.Level = value
		}
	}
	return out, rows.Err()
}

// RequestCompressionDefaults returns the global policy. Missing rows are the
// contract defaults, not ErrNotFound: unlike the deployment switch there is no
// environment-level value to fall back to.
func (s *Store) RequestCompressionDefaults(ctx context.Context) (RequestCompressionDefaults, error) {
	return requestCompressionDefaults(ctx, s.Pool)
}

// RequestCompressionDefaultsInTx reads the same rows inside the snapshot
// transaction, so the resolved policy belongs to one MVCC view.
func RequestCompressionDefaultsInTx(ctx context.Context, tx pgx.Tx) (RequestCompressionDefaults, error) {
	return requestCompressionDefaults(ctx, tx)
}

// SetRequestCompressionDefaults persists both global rows and the audit in one
// transaction.
func (s *Store) SetRequestCompressionDefaults(ctx context.Context, d RequestCompressionDefaults, a Audit) error {
	if !ValidRequestCompressionAlgorithm(d.Algorithm) {
		return &FieldError{Path: "default_request_compression_algorithm", Reason: "must be follow, identity, gzip, deflate or zstd", Kind: ErrReference}
	}
	if !ValidRequestCompressionLevel(d.Level) {
		return &FieldError{Path: "default_request_compression_level", Reason: "must be fast, balanced or best", Kind: ErrReference}
	}
	return s.mutate(ctx, a, func(tx pgx.Tx) error {
		_, e := tx.Exec(ctx, `insert into system_state(key,value) values($1,to_jsonb($2::text)),($3,to_jsonb($4::text))
 on conflict(key) do update set value=excluded.value, updated_at=now()`, requestCompressionAlgorithmKey, d.Algorithm, requestCompressionLevelKey, d.Level)
		return e
	})
}

// SetDataPlaneSettings persists the stream switch and any supplied compression
// defaults in one transaction. Nil compression fields keep their stored value,
// so concurrent partial updates cannot overwrite each other from a stale read.
func (s *Store) SetDataPlaneSettings(ctx context.Context, enabled bool, algorithm, level *string, a Audit) error {
	if algorithm != nil && !ValidRequestCompressionAlgorithm(*algorithm) {
		return &FieldError{Path: "default_request_compression_algorithm", Reason: "must be follow, identity, gzip, deflate or zstd", Kind: ErrReference}
	}
	if level != nil && !ValidRequestCompressionLevel(*level) {
		return &FieldError{Path: "default_request_compression_level", Reason: "must be fast, balanced or best", Kind: ErrReference}
	}
	return s.mutate(ctx, a, func(tx pgx.Tx) error {
		if _, e := tx.Exec(ctx, `insert into system_state(key,value) values($1,to_jsonb($2::boolean))
 on conflict(key) do update set value=excluded.value, updated_at=now()`, streamUsageInjectionKey, enabled); e != nil {
			return e
		}
		if algorithm != nil {
			if _, e := tx.Exec(ctx, `insert into system_state(key,value) values($1,to_jsonb($2::text))
 on conflict(key) do update set value=excluded.value, updated_at=now()`, requestCompressionAlgorithmKey, *algorithm); e != nil {
				return e
			}
		}
		if level != nil {
			if _, e := tx.Exec(ctx, `insert into system_state(key,value) values($1,to_jsonb($2::text))
 on conflict(key) do update set value=excluded.value, updated_at=now()`, requestCompressionLevelKey, *level); e != nil {
				return e
			}
		}
		return nil
	})
}

// StreamUsageInjection returns the stored data-plane switch. ErrNotFound means
// the operator never changed it, so the caller applies the deployment default.
func (s *Store) StreamUsageInjection(ctx context.Context) (bool, error) {
	var enabled bool
	e := s.Pool.QueryRow(ctx, `select (value)::boolean from system_state where key=$1`, streamUsageInjectionKey).Scan(&enabled)
	return enabled, normalize(e)
}

// SetStreamUsageInjection persists the switch and its audit in one transaction.
func (s *Store) SetStreamUsageInjection(ctx context.Context, enabled bool, a Audit) error {
	return s.mutate(ctx, a, func(tx pgx.Tx) error {
		_, e := tx.Exec(ctx, `insert into system_state(key,value) values($1,to_jsonb($2::boolean))
 on conflict(key) do update set value=excluded.value, updated_at=now()`, streamUsageInjectionKey, enabled)
		return e
	})
}
