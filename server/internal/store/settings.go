package store

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/businesstime"
	"github.com/IvanLi-CN/token-ne/server/internal/schedule"
	"github.com/jackc/pgx/v5"
)

const (
	streamUsageInjectionKey        = "stream_usage_injection"
	requestCompressionAlgorithmKey = "default_request_compression_algorithm"
	requestCompressionLevelKey     = "default_request_compression_level"
)

// BusinessTimezone returns the stored business timezone override and whether
// a row exists. A missing row is the environment value, not an error.
func (s *Store) BusinessTimezone(ctx context.Context) (string, bool, error) {
	var name string
	e := s.Pool.QueryRow(ctx, `select value #>> '{}' from system_state where key=$1`, businesstime.Key).Scan(&name)
	if errors.Is(e, pgx.ErrNoRows) {
		return "", false, nil
	}
	if e != nil {
		return "", false, normalize(e)
	}
	return name, true, nil
}

// SetBusinessTimezone stores the administrator's choice and re-anchors every
// enabled scheduled task in the same transaction, so cron wall-clock times
// change together with the KPI day boundary.
func (s *Store) SetBusinessTimezone(ctx context.Context, name string, a Audit) error {
	normalized, err := businesstime.Normalize(name)
	if err != nil {
		return &FieldError{Path: "timezone", Reason: "must be an IANA timezone region name", Kind: ErrReference}
	}
	loc, err := time.LoadLocation(normalized)
	if err != nil {
		return &FieldError{Path: "timezone", Reason: "must be an IANA timezone region name", Kind: ErrReference}
	}
	now := time.Now()
	return s.mutate(ctx, a, func(tx pgx.Tx) error {
		if _, e := tx.Exec(ctx, `insert into system_state(key,value) values($1,to_jsonb($2::text))
 on conflict(key) do update set value=excluded.value, updated_at=now()`, businesstime.Key, normalized); e != nil {
			return e
		}
		rows, e := tx.Query(ctx, `select key,kind,subject_id::text,cron_expression from scheduled_tasks where enabled for update`)
		if e != nil {
			return e
		}
		type enabledTask struct {
			key, kind, cron string
			subject         *string
		}
		tasks := []enabledTask{}
		for rows.Next() {
			var t enabledTask
			if e = rows.Scan(&t.key, &t.kind, &t.subject, &t.cron); e != nil {
				rows.Close()
				return e
			}
			tasks = append(tasks, t)
		}
		rows.Close()
		if e = rows.Err(); e != nil {
			return e
		}
		for _, t := range tasks {
			next, e := schedule.Next(t.cron, now, loc)
			if e != nil {
				return e
			}
			if next.IsZero() {
				return schedule.ErrInvalidCron
			}
			interval := schedule.IntervalSeconds(t.cron, now, loc)
			if _, e := tx.Exec(ctx, `update scheduled_tasks set interval_seconds=$2,next_run_at=$3,updated_at=clock_timestamp() where key=$1`, t.key, interval, next); e != nil {
				return e
			}
			if t.kind != "proxy.subscription.refresh" {
				continue
			}
			if t.subject != nil {
				if _, e := tx.Exec(ctx, `update proxy_subscriptions set interval_seconds=$2,updated_at=now() where id=$1`, *t.subject, interval); e != nil {
					return e
				}
			} else if _, e := tx.Exec(ctx, `update proxy_subscriptions set interval_seconds=$1,updated_at=now()`, interval); e != nil {
				return e
			}
		}
		return nil
	})
}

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
