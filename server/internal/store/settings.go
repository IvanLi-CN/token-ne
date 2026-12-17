package store

import (
	"context"
	"errors"
	"fmt"
	"net"
	"strconv"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/businesstime"
	"github.com/IvanLi-CN/token-ne/server/internal/schedule"
	"github.com/IvanLi-CN/token-ne/server/internal/upstreampolicy"
	"github.com/jackc/pgx/v5"
)

const (
	streamUsageInjectionKey               = "stream_usage_injection"
	upstreamEgressAllowInsecureKey        = "allow_insecure_upstreams"
	requestCompressionAlgorithmKey        = "default_request_compression_algorithm"
	requestCompressionLevelKey            = "default_request_compression_level"
	affinityLastResortMaxContextTokensKey = "affinity_last_resort_max_context_tokens"
	affinityStandardMaxContextTokensKey   = "affinity_standard_max_context_tokens"
)

// upstreamEgressLockSQL serializes upstream writes with the egress setting so
// a strict disable cannot race an upstream save.
const upstreamEgressLockSQL = "select pg_advisory_xact_lock(hashtext('upstream-egress-policy'))"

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

// AffinityPreferences is the global automatic tier-handover policy. Both
// thresholds are observed context token counts, not the current request size.
type AffinityPreferences struct {
	LastResortMaxContextTokens int64 `json:"last_resort_max_context_tokens"`
	StandardMaxContextTokens   int64 `json:"standard_max_context_tokens"`
}

const (
	MinAffinityContextTokens = 10_000
	MaxAffinityContextTokens = 10_000_000
)

func DefaultAffinityPreferences() AffinityPreferences {
	return AffinityPreferences{
		LastResortMaxContextTokens: 100_000,
		StandardMaxContextTokens:   50_000,
	}
}

func ValidAffinityContextTokens(v int64) bool {
	return v >= MinAffinityContextTokens && v <= MaxAffinityContextTokens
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

// affinityPreferences reads both thresholds from one query handle. Absent rows
// keep the product defaults, so a deployment that never changed them publishes
// the 100k/50k policy.
func affinityPreferences(ctx context.Context, q settingsQueryer) (AffinityPreferences, error) {
	out := DefaultAffinityPreferences()
	rows, err := q.Query(ctx, `select key, value #>> '{}' from system_state where key = any($1::text[])`, []string{affinityLastResortMaxContextTokensKey, affinityStandardMaxContextTokensKey})
	if err != nil {
		return out, err
	}
	defer rows.Close()
	for rows.Next() {
		var key, value string
		if err = rows.Scan(&key, &value); err != nil {
			return out, err
		}
		n, err := strconv.ParseInt(value, 10, 64)
		if err != nil || !ValidAffinityContextTokens(n) {
			return out, fmt.Errorf("invalid stored %s %q", key, value)
		}
		switch key {
		case affinityLastResortMaxContextTokensKey:
			out.LastResortMaxContextTokens = n
		case affinityStandardMaxContextTokensKey:
			out.StandardMaxContextTokens = n
		}
	}
	return out, rows.Err()
}

func (s *Store) AffinityPreferences(ctx context.Context) (AffinityPreferences, error) {
	return affinityPreferences(ctx, s.Pool)
}

func AffinityPreferencesInTx(ctx context.Context, tx pgx.Tx) (AffinityPreferences, error) {
	return affinityPreferences(ctx, tx)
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

// SetDataPlaneSettings persists the stream switch, any supplied compression
// defaults, and any supplied affinity thresholds in one transaction. Nil
// fields keep their stored value, so concurrent partial updates cannot
// overwrite each other from a stale read.
func (s *Store) SetDataPlaneSettings(ctx context.Context, enabled bool, algorithm, level *string, affinityLastResort, affinityStandard *int64, a Audit) error {
	if algorithm != nil && !ValidRequestCompressionAlgorithm(*algorithm) {
		return &FieldError{Path: "default_request_compression_algorithm", Reason: "must be follow, identity, gzip, deflate or zstd", Kind: ErrReference}
	}
	if level != nil && !ValidRequestCompressionLevel(*level) {
		return &FieldError{Path: "default_request_compression_level", Reason: "must be fast, balanced or best", Kind: ErrReference}
	}
	if affinityLastResort != nil && !ValidAffinityContextTokens(*affinityLastResort) {
		return &FieldError{Path: "affinity_last_resort_max_context_tokens", Reason: "must be between 10000 and 10000000 tokens", Kind: ErrReference}
	}
	if affinityStandard != nil && !ValidAffinityContextTokens(*affinityStandard) {
		return &FieldError{Path: "affinity_standard_max_context_tokens", Reason: "must be between 10000 and 10000000 tokens", Kind: ErrReference}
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
		if affinityLastResort != nil {
			if _, e := tx.Exec(ctx, `insert into system_state(key,value) values($1,to_jsonb($2::bigint))
 on conflict(key) do update set value=excluded.value, updated_at=now()`, affinityLastResortMaxContextTokensKey, *affinityLastResort); e != nil {
				return e
			}
		}
		if affinityStandard != nil {
			if _, e := tx.Exec(ctx, `insert into system_state(key,value) values($1,to_jsonb($2::bigint))
 on conflict(key) do update set value=excluded.value, updated_at=now()`, affinityStandardMaxContextTokensKey, *affinityStandard); e != nil {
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

// UpstreamEgress reports the stored relaxed-egress override and whether the
// administrator ever saved one. A missing row is the deployment default, not
// an error.
func (s *Store) UpstreamEgress(ctx context.Context) (bool, bool, error) {
	return upstreamEgressFrom(ctx, s.Pool)
}

// UpstreamEgressConflictError means the current policy no longer permits the
// upstream's base URL. The API maps it to a retryable 409.
type UpstreamEgressConflictError struct {
	Path   string
	Reason string
}

func (e *UpstreamEgressConflictError) Error() string { return e.Path + ": " + e.Reason }

// Unwrap exposes ErrConflict so a caller that does not special-case the type
// still maps the write to a conflict instead of storage unavailability.
func (e *UpstreamEgressConflictError) Unwrap() error { return ErrConflict }

type queryRower interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}

func upstreamEgressFrom(ctx context.Context, q queryRower) (bool, bool, error) {
	var allow bool
	e := q.QueryRow(ctx, `select (value)::boolean from system_state where key=$1`, upstreamEgressAllowInsecureKey).Scan(&allow)
	if errors.Is(e, pgx.ErrNoRows) {
		return false, false, nil
	}
	if e != nil {
		return false, false, normalize(e)
	}
	return allow, true, nil
}

// lookupIPAddr is injectable so the DNS branch can be tested deterministically.
var lookupIPAddr = net.DefaultResolver.LookupIPAddr

// requireUpstreamEgress re-reads the policy inside the caller's locked
// transaction. The deployment default is immutable at runtime; a stored row
// wins over it. Only the strict policy needs a URL check.
func requireUpstreamEgress(ctx context.Context, tx pgx.Tx, u Upstream, defaultAllowInsecure bool) error {
	allow, stored, e := upstreamEgressFrom(ctx, tx)
	if e != nil {
		return e
	}
	effective := defaultAllowInsecure
	if stored {
		effective = allow
	}
	if effective {
		return nil
	}
	reason, host := upstreampolicy.StrictBaseURLConflict(u.BaseURL)
	if reason != "" {
		return &UpstreamEgressConflictError{Path: "base_url", Reason: reason}
	}
	if host != "" {
		lookupCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
		defer cancel()
		if ips, e := lookupIPAddr(lookupCtx, host); e == nil {
			for _, ip := range ips {
				if !upstreampolicy.PublicIP(ip.IP) {
					return &UpstreamEgressConflictError{Path: "base_url", Reason: "resolves to a non-public address"}
				}
			}
		}
	}
	return nil
}

// UpstreamEgressConflict is one active upstream the strict policy would reject.
// The store returns the rows so the API can build the same details for a failed
// disable or reset without re-reading them outside the transaction.
type UpstreamEgressConflict struct {
	ID     string
	Name   string
	Reason string
}

// SetUpstreamEgress writes the override, or deletes it when allow is nil, under
// the same advisory lock upstream writes take. The check callback runs inside
// the transaction, so a concurrent upstream save cannot slip an unsafe row
// between the conflict scan and the settings write.
func (s *Store) SetUpstreamEgress(ctx context.Context, allow *bool, a Audit, check func([]Upstream) ([]UpstreamEgressConflict, error)) ([]UpstreamEgressConflict, error) {
	tx, e := s.Pool.Begin(ctx)
	if e != nil {
		return nil, e
	}
	defer tx.Rollback(ctx)
	if _, e = tx.Exec(ctx, upstreamEgressLockSQL); e != nil {
		return nil, e
	}
	if check != nil {
		rows, e := upstreamsTx(ctx, tx)
		if e != nil {
			return nil, e
		}
		conflicts, e := check(rows)
		if e != nil {
			return nil, e
		}
		if len(conflicts) > 0 {
			return conflicts, nil
		}
	}
	if allow == nil {
		_, e = tx.Exec(ctx, `delete from system_state where key=$1`, upstreamEgressAllowInsecureKey)
	} else {
		_, e = tx.Exec(ctx, `insert into system_state(key,value) values($1,to_jsonb($2::boolean))
 on conflict(key) do update set value=excluded.value, updated_at=now()`, upstreamEgressAllowInsecureKey, *allow)
	}
	if e != nil {
		return nil, normalize(e)
	}
	if e = writeAudit(ctx, tx, a); e != nil {
		return nil, e
	}
	if e = tx.Commit(ctx); e != nil {
		return nil, e
	}
	return nil, nil
}

// upstreamsTx is the active-upstream read used by the egress check. It stays in
// the same transaction as the settings write.
func upstreamsTx(ctx context.Context, tx pgx.Tx) ([]Upstream, error) {
	rows, e := tx.Query(ctx, "select "+upstreamColumns+" from upstreams where archived_at is null order by created_at,id")
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	out := []Upstream{}
	for rows.Next() {
		u, e := scanUpstream(rows)
		if e != nil {
			return nil, e
		}
		out = append(out, u)
	}
	if e = rows.Err(); e != nil {
		return nil, e
	}
	// The strict egress check must know which upstreams are proxy-bound: a bound
	// upstream keeps remote DNS instead of being resolved here.
	ids := make([]string, 0, len(out))
	for i := range out {
		ids = append(ids, out[i].ID)
	}
	pools, e := egressPoolsFor(ctx, tx, ids)
	if e != nil {
		return nil, e
	}
	for i := range out {
		out[i].EgressProxyIDs = pools[out[i].ID]
		if out[i].EgressProxyIDs == nil {
			out[i].EgressProxyIDs = []string{}
		}
	}
	return out, nil
}
