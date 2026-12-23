package store

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/IvanLi-CN/token-ne/server/internal/usage"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// AffinityKey is the metadata pair that identifies a conversation. It never
// carries prompt content.
type AffinityKey struct {
	DownstreamKeyID string `json:"downstream_key_id"`
	PromptCacheKey  string `json:"prompt_cache_key"`
}

type AffinityFallback struct {
	UpstreamID   string    `json:"upstream_id"`
	UpstreamName string    `json:"upstream_name,omitempty"`
	Updated      time.Time `json:"updated_at"`
}

type AffinityBinding struct {
	ResolvedModelID string    `json:"resolved_model_id"`
	RequestedModel  string    `json:"requested_model"`
	UpstreamID      string    `json:"upstream_id"`
	UpstreamName    string    `json:"upstream_name,omitempty"`
	Source          string    `json:"source"`
	Generation      int64     `json:"generation"`
	RecentUpstreams []string  `json:"recent_upstreams"`
	LastInputTokens *int64    `json:"last_input_tokens,omitempty"`
	Created         time.Time `json:"created_at"`
	Updated         time.Time `json:"updated_at"`
	LastUsed        time.Time `json:"last_used_at"`
}

type AffinityState struct {
	Key      AffinityKey       `json:"key"`
	Epoch    int64             `json:"epoch"`
	Fallback *AffinityFallback `json:"fallback"`
	Binding  *AffinityBinding  `json:"binding"`
}

// AffinityResolution is the routing hint returned to a core. A nil fallback and
// nil binding mean no affinity exists yet.
type AffinityResolution struct {
	Epoch           int64             `json:"epoch"`
	Fallback        *AffinityFallback `json:"fallback"`
	Exact           *AffinityBinding  `json:"exact"`
	RecentUpstreams []string          `json:"recent_upstreams"`
}

// AffinityObservation is the terminal fact a core reports. CompleteSuccess is
// false for stream failures and client disconnects; upstream_id is the target
// of the terminal attempt. ObservedGeneration is nil when the attempt started
// before any exact binding existed.
type AffinityObservation struct {
	InstanceID         string `json:"instance_id"`
	RequestID          string `json:"request_id"`
	DownstreamKeyID    string `json:"downstream_key_id"`
	PromptCacheKey     string `json:"prompt_cache_key"`
	ResolvedModelID    string `json:"resolved_model_id"`
	RequestedModel     string `json:"requested_model"`
	UpstreamID         string `json:"upstream_id"`
	ObservedEpoch      int64  `json:"observed_epoch"`
	ObservedGeneration *int64 `json:"observed_generation"`
	AffinitySource     string `json:"affinity_source"`
	CompleteSuccess    bool   `json:"complete_success"`
	InputTokens        *int64 `json:"input_tokens"`
}

type AffinityObserveResult struct {
	Applied         bool              `json:"applied"`
	Reason          string            `json:"reason"`
	Epoch           int64             `json:"epoch"`
	Fallback        *AffinityFallback `json:"fallback"`
	Exact           *AffinityBinding  `json:"exact"`
	RecentUpstreams []string          `json:"recent_upstreams"`
}

type AffinitySnapshotKey struct {
	AffinityKey
	Epoch    int64             `json:"epoch"`
	Fallback *AffinityFallback `json:"fallback"`
	Exacts   []AffinityBinding `json:"exacts"`
}

type AffinitySnapshotPage struct {
	ManualEpoch int64                 `json:"manual_epoch"`
	Keys        []AffinitySnapshotKey `json:"keys"`
	NextCursor  string                `json:"next_cursor"`
}

type AffinityDetail struct {
	Key      AffinityKey       `json:"key"`
	Epoch    int64             `json:"epoch"`
	Fallback *AffinityFallback `json:"fallback"`
	Bindings []AffinityBinding `json:"bindings"`
}

// AffinityStore is the control-plane side of the affinity protocol. It is kept
// separate from Repository so the management router can mount the surface
// without widening every test fake.
type AffinityStore interface {
	ResolveAffinity(context.Context, string, string, string) (AffinityResolution, error)
	ObserveAffinity(context.Context, AffinityObservation) (AffinityObserveResult, error)
	AffinitySnapshot(context.Context, string, int) (AffinitySnapshotPage, error)
}

type AffinityAdmin interface {
	AffinityStore
	AffinityDetail(context.Context, string, string) (AffinityDetail, error)
	// AffinityRequests reads one conversation's recorded requests. It is a
	// management read, not part of the core-facing protocol surface.
	AffinityRequests(context.Context, string, string, string, int) (AffinityRequestPage, error)
	BindAffinityFallback(context.Context, string, string, string, Audit) (AffinityDetail, error)
	ClearAffinityFallback(context.Context, string, string, Audit) (AffinityDetail, error)
	ResetAffinity(context.Context, string, string, Audit) (AffinityDetail, error)
}

type affinityCursor struct {
	Manual   bool      `json:"m"`
	LastUsed time.Time `json:"t"`
	Key      string    `json:"k"`
	Prompt   string    `json:"p"`
}

const affinityManualEpochKey = "affinity_manual_epoch"

// AffinityFingerprint is the stable, non-secret label used by the management
// UI, audit and logs. It is never a storage key.
func AffinityFingerprint(downstreamID, prompt string) string {
	hash := sha256.New()
	hash.Write([]byte("token-ne/affinity-fingerprint/v1"))
	for _, value := range []string{downstreamID, prompt} {
		var length [4]byte
		binary.BigEndian.PutUint32(length[:], uint32(len(value)))
		hash.Write(length[:])
		hash.Write([]byte(value))
	}
	sum := hash.Sum(nil)
	return base64.RawURLEncoding.EncodeToString(sum[:16])
}

func affinityPair(downstreamID, prompt string) (AffinityKey, error) {
	parsed, e := uuid.Parse(downstreamID)
	if e != nil {
		return AffinityKey{}, ErrNotFound
	}
	normalized := usage.NormalizePromptCacheKey(&prompt)
	if normalized == nil {
		return AffinityKey{}, &FieldError{Path: "prompt_cache_key", Reason: "must contain 1 to 256 characters without NUL", Kind: ErrReference}
	}
	return AffinityKey{DownstreamKeyID: parsed.String(), PromptCacheKey: *normalized}, nil
}

func affinityUpstreamID(id string) (string, error) {
	if _, e := uuid.Parse(id); e != nil {
		return "", &FieldError{Path: "upstream_id", Reason: "must be a UUID", Kind: ErrReference}
	}
	return id, nil
}

// AffinityManualEpoch is the persisted manual-epoch counter. It survives a
// control-plane restart and is carried by every snapshot.
func (s *Store) AffinityManualEpoch(ctx context.Context) (int64, error) {
	return affinityManualEpoch(ctx, s.Pool)
}

type affinityRowScanner interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}

func affinityManualEpoch(ctx context.Context, q affinityRowScanner) (int64, error) {
	var epoch int64
	e := q.QueryRow(ctx, `select coalesce((value #>> '{}')::bigint, 0) from system_state where key=$1`, affinityManualEpochKey).Scan(&epoch)
	if errors.Is(e, pgx.ErrNoRows) {
		return 0, nil
	}
	return epoch, e
}

func bumpAffinityManualEpoch(ctx context.Context, tx pgx.Tx) error {
	_, e := tx.Exec(ctx, `insert into system_state(key,value) values($1, to_jsonb(1))
 on conflict(key) do update set value=to_jsonb(coalesce((system_state.value #>> '{}')::bigint,0)+1), updated_at=now()`, affinityManualEpochKey)
	return e
}

// bumpAffinityEpochForUpstream invalidates prewarmed exact bindings and
// fallbacks when an upstream leaves live routing. The global manual epoch is
// the durable signal every core applies on its next config pull.
func bumpAffinityEpochForUpstream(ctx context.Context, tx pgx.Tx, id string) error {
	var referenced bool
	if e := tx.QueryRow(ctx, `select exists(select 1 from conversation_affinity_fallbacks where upstream_id=$1)
 or exists(select 1 from conversation_affinity_bindings where upstream_id=$1)`, id).Scan(&referenced); e != nil {
		return e
	}
	if !referenced {
		return nil
	}
	return bumpAffinityManualEpoch(ctx, tx)
}

func bumpAffinityEpochForModel(ctx context.Context, tx pgx.Tx, id string) error {
	var referenced bool
	if e := tx.QueryRow(ctx, `select exists(select 1 from conversation_affinity_bindings where resolved_model_id=$1)`, id).Scan(&referenced); e != nil {
		return e
	}
	if !referenced {
		return nil
	}
	return bumpAffinityManualEpoch(ctx, tx)
}

func bumpAffinityEpochForKey(ctx context.Context, tx pgx.Tx, id string) error {
	var referenced bool
	if e := tx.QueryRow(ctx, `select exists(select 1 from conversation_affinity_fallbacks where downstream_key_id=$1)
 or exists(select 1 from conversation_affinity_bindings where downstream_key_id=$1)`, id).Scan(&referenced); e != nil {
		return e
	}
	if !referenced {
		return nil
	}
	return bumpAffinityManualEpoch(ctx, tx)
}

func scanAffinityFallback(row pgx.Row) (*AffinityFallback, error) {
	var f AffinityFallback
	e := row.Scan(&f.UpstreamID, &f.UpstreamName, &f.Updated)
	if errors.Is(e, pgx.ErrNoRows) {
		return nil, nil
	}
	return &f, e
}

const affinityBindingColumns = "b.resolved_model_id,b.requested_model,b.upstream_id::text,u.name,b.source,b.generation,b.recent_upstreams,b.last_input_tokens,b.created_at,b.updated_at,b.last_used_at"

func scanAffinityBinding(row pgx.Row) (*AffinityBinding, error) {
	var b AffinityBinding
	var recent []byte
	e := row.Scan(&b.ResolvedModelID, &b.RequestedModel, &b.UpstreamID, &b.UpstreamName, &b.Source, &b.Generation, &recent, &b.LastInputTokens, &b.Created, &b.Updated, &b.LastUsed)
	if errors.Is(e, pgx.ErrNoRows) {
		return nil, nil
	}
	if e == nil {
		b.RecentUpstreams = []string{}
		_ = json.Unmarshal(recent, &b.RecentUpstreams)
	}
	return &b, e
}

// prependRecent keeps the MRU bounded and moves the successful upstream to
// the front. The list is a routing hint, never a candidate eligibility rule.
func prependRecent(recent []string, upstream string) []string {
	out := make([]string, 0, 4)
	out = append(out, upstream)
	for _, id := range recent {
		if id == upstream {
			continue
		}
		if len(out) == 4 {
			break
		}
		out = append(out, id)
	}
	return out
}

func recentJSON(recent []string) []byte {
	raw, _ := json.Marshal(recent)
	return raw
}

func readAffinityState(ctx context.Context, q affinityRowScanner, key AffinityKey, model string) (AffinityState, error) {
	state := AffinityState{Key: key}
	if e := q.QueryRow(ctx, `select epoch from conversation_affinity_epochs where downstream_key_id=$1 and prompt_cache_key=$2`, key.DownstreamKeyID, key.PromptCacheKey).Scan(&state.Epoch); e != nil && !errors.Is(e, pgx.ErrNoRows) {
		return state, e
	}
	var e error
	state.Fallback, e = scanAffinityFallback(q.QueryRow(ctx, `select f.upstream_id::text,u.name,f.updated_at from conversation_affinity_fallbacks f join upstreams u on u.id=f.upstream_id where f.downstream_key_id=$1 and f.prompt_cache_key=$2 and u.archived_at is null`, key.DownstreamKeyID, key.PromptCacheKey))
	if e != nil {
		return state, e
	}
	state.Binding, e = scanAffinityBinding(q.QueryRow(ctx, `select `+affinityBindingColumns+`
 from conversation_affinity_bindings b join upstreams u on u.id=b.upstream_id
 where b.downstream_key_id=$1 and b.prompt_cache_key=$2 and b.resolved_model_id=$3 and u.archived_at is null
   and exists(select 1 from models m where m.model_id=b.resolved_model_id and m.archived_at is null)`, key.DownstreamKeyID, key.PromptCacheKey, model))
	return state, e
}

func readAffinityResolution(ctx context.Context, q affinityRowScanner, key AffinityKey, model string) (AffinityResolution, error) {
	var out AffinityResolution
	if e := q.QueryRow(ctx, `select epoch from conversation_affinity_epochs where downstream_key_id=$1 and prompt_cache_key=$2`, key.DownstreamKeyID, key.PromptCacheKey).Scan(&out.Epoch); e != nil && !errors.Is(e, pgx.ErrNoRows) {
		return out, e
	}
	var e error
	out.Fallback, e = scanAffinityFallback(q.QueryRow(ctx, `select f.upstream_id::text,u.name,f.updated_at from conversation_affinity_fallbacks f join upstreams u on u.id=f.upstream_id where f.downstream_key_id=$1 and f.prompt_cache_key=$2 and u.archived_at is null`, key.DownstreamKeyID, key.PromptCacheKey))
	if e != nil {
		return out, e
	}
	out.Exact, e = scanAffinityBinding(q.QueryRow(ctx, `select `+affinityBindingColumns+`
 from conversation_affinity_bindings b join upstreams u on u.id=b.upstream_id
 where b.downstream_key_id=$1 and b.prompt_cache_key=$2 and b.resolved_model_id=$3 and u.archived_at is null
   and exists(select 1 from models m where m.model_id=b.resolved_model_id and m.archived_at is null)`, key.DownstreamKeyID, key.PromptCacheKey, model))
	if out.Exact != nil {
		out.RecentUpstreams = out.Exact.RecentUpstreams
	}
	return out, e
}

// ResolveAffinity returns the epoch, fallback owner and exact-model binding.
func (s *Store) ResolveAffinity(ctx context.Context, downstreamID, prompt, model string) (AffinityResolution, error) {
	key, e := affinityPair(downstreamID, prompt)
	if e != nil {
		return AffinityResolution{}, e
	}
	return readAffinityResolution(ctx, s.Pool, key, model)
}

// validateAffinityObservation checks reference fields before any database read
// and returns the normalized affinity pair.
func validateAffinityObservation(o AffinityObservation) (AffinityKey, error) {
	key, e := affinityPair(o.DownstreamKeyID, o.PromptCacheKey)
	if e != nil {
		return AffinityKey{}, e
	}
	if _, e = affinityUpstreamID(o.UpstreamID); e != nil {
		return AffinityKey{}, e
	}
	if _, e = uuid.Parse(o.InstanceID); e != nil {
		return AffinityKey{}, &FieldError{Path: "instance_id", Reason: "must be a UUID", Kind: ErrReference}
	}
	if n := utf8.RuneCountInString(o.RequestID); n < 1 || n > 128 || strings.ContainsRune(o.RequestID, 0) {
		return AffinityKey{}, &FieldError{Path: "request_id", Reason: "must contain 1 to 128 characters", Kind: ErrReference}
	}
	if o.InputTokens != nil && *o.InputTokens < 0 {
		return AffinityKey{}, &FieldError{Path: "input_tokens", Reason: "must be zero or greater", Kind: ErrReference}
	}
	return key, nil
}

// ObserveAffinity applies a core observation using CAS on the exact binding
// generation. A stale observation is never an error: the caller receives the
// current state and can mark the conversation for re-resolution.
func (s *Store) ObserveAffinity(ctx context.Context, o AffinityObservation) (AffinityObserveResult, error) {
	key, e := validateAffinityObservation(o)
	if e != nil {
		return AffinityObserveResult{}, e
	}
	// request_id is an opaque correlation token, while the observation table
	// needs a stable UUID key. Hashing preserves retry idempotency without
	// forcing clients or cores to expose UUID-shaped correlation IDs.
	observationID := uuid.NewSHA1(uuid.NameSpaceOID, []byte(o.InstanceID+"\x00"+o.RequestID)).String()
	var previous []byte
	e = s.Pool.QueryRow(ctx, `select result from conversation_affinity_observations where instance_id=$1 and observation_id=$2`, o.InstanceID, observationID).Scan(&previous)
	if e == nil {
		var result AffinityObserveResult
		return result, json.Unmarshal(previous, &result)
	}
	if !errors.Is(e, pgx.ErrNoRows) {
		return AffinityObserveResult{}, e
	}
	if o.ResolvedModelID == "" {
		return AffinityObserveResult{}, &FieldError{Path: "resolved_model_id", Reason: "must not be empty", Kind: ErrReference}
	}
	switch o.AffinitySource {
	case "fresh", "exact", "manual", "temporary_failover", "fault_failover", "tier_preference":
	default:
		return AffinityObserveResult{}, &FieldError{Path: "affinity_source", Reason: "unknown affinity source", Kind: ErrReference}
	}
	tx, e := s.Pool.Begin(ctx)
	if e != nil {
		return AffinityObserveResult{}, e
	}
	defer tx.Rollback(ctx)
	result := AffinityObserveResult{}
	finish := func(reason string) (AffinityObserveResult, error) {
		result.Reason = reason
		if e := fillAffinityObserveResult(ctx, tx, key, o.ResolvedModelID, &result); e != nil {
			return AffinityObserveResult{}, e
		}
		if result.Applied {
			// Touch the fencing row so a concurrent prune's FOR UPDATE sees a
			// new tuple and re-evaluates the 37-day predicate.
			if _, e := tx.Exec(ctx, `update conversation_affinity_epochs set updated_at=now()
 where downstream_key_id=$1 and prompt_cache_key=$2`, key.DownstreamKeyID, key.PromptCacheKey); e != nil {
				return AffinityObserveResult{}, e
			}
		}
		raw, _ := json.Marshal(result)
		tag, e := tx.Exec(ctx, `insert into conversation_affinity_observations(instance_id,observation_id,result) values($1,$2,$3::jsonb) on conflict do nothing`, o.InstanceID, observationID, raw)
		if e != nil {
			return AffinityObserveResult{}, e
		}
		if tag.RowsAffected() == 0 {
			var first []byte
			if e := tx.QueryRow(ctx, `select result from conversation_affinity_observations where instance_id=$1 and observation_id=$2`, o.InstanceID, observationID).Scan(&first); e != nil {
				return AffinityObserveResult{}, e
			}
			var existing AffinityObserveResult
			if e := json.Unmarshal(first, &existing); e != nil {
				return AffinityObserveResult{}, e
			}
			return existing, tx.Rollback(ctx)
		}
		return result, tx.Commit(ctx)
	}
	if !o.CompleteSuccess {
		return finish("not_complete_success")
	}
	// An archived model must not gain an epoch or an exact binding from a stale
	// core observation. Check before the epoch upsert so the archived target
	// leaves no new affinity state behind.
	var modelLive bool
	if e = tx.QueryRow(ctx, `select exists(select 1 from models where model_id=$1 and archived_at is null)`, o.ResolvedModelID).Scan(&modelLive); e != nil {
		return AffinityObserveResult{}, e
	}
	if !modelLive {
		return finish("unknown_binding")
	}
	// Serialize observers before the CAS decision, including the first one
	// where no epoch row exists yet. Incomplete observations do not create a
	// conversation row.
	var epoch int64
	e = tx.QueryRow(ctx, `insert into conversation_affinity_epochs(downstream_key_id,prompt_cache_key) values($1,$2)
 on conflict(downstream_key_id,prompt_cache_key) do update set updated_at=conversation_affinity_epochs.updated_at
 returning epoch`, key.DownstreamKeyID, key.PromptCacheKey).Scan(&epoch)
	if e != nil {
		return AffinityObserveResult{}, e
	}
	result.Epoch = epoch
	if o.ObservedEpoch != epoch {
		return finish("stale_epoch")
	}
	// The target may have been archived after the core resolved it. Reject the
	// observation before any exact-binding update or insert can resurrect it.
	var live bool
	if e = tx.QueryRow(ctx, `select exists(select 1 from upstreams where id=$1 and archived_at is null)`, o.UpstreamID).Scan(&live); e != nil {
		return AffinityObserveResult{}, e
	}
	if !live {
		return finish("unknown_binding")
	}
	exact, e := scanAffinityBinding(tx.QueryRow(ctx, `select `+affinityBindingColumns+`
 from conversation_affinity_bindings b join upstreams u on u.id=b.upstream_id
where b.downstream_key_id=$1 and b.prompt_cache_key=$2 and b.resolved_model_id=$3 and u.archived_at is null for update of b`, key.DownstreamKeyID, key.PromptCacheKey, o.ResolvedModelID))
	if e != nil {
		return AffinityObserveResult{}, e
	}
	switch {
	case exact != nil:
		switch {
		case o.ObservedGeneration != nil && *o.ObservedGeneration == exact.Generation:
			if exact.UpstreamID != o.UpstreamID {
				// A success on another upstream rewrites an automatic binding. This
				// includes temporary failover: the channel that actually completed
				// the request becomes the new affinity target. Manual bindings stay
				// hard and are never replaced.
				if exact.Source != "automatic" {
					return finish("generation_conflict")
				}
				if o.AffinitySource != "temporary_failover" && o.AffinitySource != "fault_failover" && o.AffinitySource != "tier_preference" {
					return finish("generation_conflict")
				}
				recent := prependRecent(exact.RecentUpstreams, o.UpstreamID)
				if _, e = tx.Exec(ctx, `update conversation_affinity_bindings set upstream_id=$4, generation=generation+1, recent_upstreams=$5::jsonb, last_input_tokens=coalesce($6,last_input_tokens), updated_at=now(), last_used_at=now()
where downstream_key_id=$1 and prompt_cache_key=$2 and resolved_model_id=$3`, key.DownstreamKeyID, key.PromptCacheKey, o.ResolvedModelID, o.UpstreamID, recentJSON(recent), o.InputTokens); e != nil {
					return AffinityObserveResult{}, e
				}
				result.Applied = true
				return finish("replaced")
			}
			recent := prependRecent(exact.RecentUpstreams, o.UpstreamID)
			if _, e = tx.Exec(ctx, `update conversation_affinity_bindings set recent_upstreams=$4::jsonb, last_input_tokens=coalesce($5,last_input_tokens), last_used_at=now()
where downstream_key_id=$1 and prompt_cache_key=$2 and resolved_model_id=$3`, key.DownstreamKeyID, key.PromptCacheKey, o.ResolvedModelID, recentJSON(recent), o.InputTokens); e != nil {
				return AffinityObserveResult{}, e
			}
			result.Applied = true
			return finish("confirmed")
		case o.ObservedGeneration == nil:
			if exact.UpstreamID != o.UpstreamID {
				return finish("generation_conflict")
			}
			recent := prependRecent(exact.RecentUpstreams, o.UpstreamID)
			if _, e = tx.Exec(ctx, `update conversation_affinity_bindings set recent_upstreams=$4::jsonb, last_input_tokens=coalesce($5,last_input_tokens), last_used_at=now()
where downstream_key_id=$1 and prompt_cache_key=$2 and resolved_model_id=$3`, key.DownstreamKeyID, key.PromptCacheKey, o.ResolvedModelID, recentJSON(recent), o.InputTokens); e != nil {
				return AffinityObserveResult{}, e
			}
			result.Applied = true
			return finish("confirmed")
		default:
			return finish("generation_conflict")
		}
	default:
		if o.ObservedGeneration != nil {
			return finish("unknown_binding")
		}
		if o.AffinitySource == "fault_failover" || o.AffinitySource == "tier_preference" {
			return finish("generation_conflict")
		}
		fallback, e := scanAffinityFallback(tx.QueryRow(ctx, `select f.upstream_id::text,u.name,f.updated_at from conversation_affinity_fallbacks f join upstreams u on u.id=f.upstream_id where f.downstream_key_id=$1 and f.prompt_cache_key=$2 and u.archived_at is null`, key.DownstreamKeyID, key.PromptCacheKey))
		if e != nil {
			return AffinityObserveResult{}, e
		}
		if fallback != nil && fallback.UpstreamID != o.UpstreamID {
			return finish("fallback_mismatch")
		}
		source := "automatic"
		if fallback != nil {
			source = "manual_seed"
		}
		// A stale core can report a success for an upstream archived after it
		// resolved. The target must still be live at insert time, or the
		// observation becomes an unknown binding instead of resurrecting it.
		tag, e := tx.Exec(ctx, `insert into conversation_affinity_bindings(downstream_key_id,prompt_cache_key,resolved_model_id,requested_model,upstream_id,source,recent_upstreams,last_input_tokens)
select $1,$2,$3,$4,u.id,$6,$7::jsonb,$8 from upstreams u where u.id=$5 and u.archived_at is null
on conflict(downstream_key_id,prompt_cache_key,resolved_model_id) do update
set upstream_id=excluded.upstream_id,requested_model=excluded.requested_model,source=excluded.source,
	    generation=conversation_affinity_bindings.generation+1,recent_upstreams=excluded.recent_upstreams,last_input_tokens=coalesce(excluded.last_input_tokens,conversation_affinity_bindings.last_input_tokens),updated_at=now(),last_used_at=now()`, key.DownstreamKeyID, key.PromptCacheKey, o.ResolvedModelID, o.RequestedModel, o.UpstreamID, source, recentJSON([]string{o.UpstreamID}), o.InputTokens)
		if e != nil {
			return AffinityObserveResult{}, e
		}
		if tag.RowsAffected() == 0 {
			return finish("unknown_binding")
		}
		result.Applied = true
		return finish("created")
	}
}

func fillAffinityObserveResult(ctx context.Context, tx pgx.Tx, key AffinityKey, model string, result *AffinityObserveResult) error {
	state, e := readAffinityState(ctx, tx, key, model)
	if e != nil {
		return e
	}
	result.Epoch = state.Epoch
	result.Fallback = state.Fallback
	result.Exact = state.Binding
	if state.Binding != nil {
		result.RecentUpstreams = state.Binding.RecentUpstreams
	} else {
		result.RecentUpstreams = []string{}
	}
	return nil
}

// AffinitySnapshot returns the prewarm page for one core instance. Keys owned
// by a manual fallback come first.
func (s *Store) AffinitySnapshot(ctx context.Context, cursor string, limit int) (AffinitySnapshotPage, error) {
	if limit <= 0 || limit > 1000 {
		limit = 1000
	}
	var c affinityCursor
	if cursor != "" {
		raw, e := base64.RawURLEncoding.DecodeString(cursor)
		if e != nil || json.Unmarshal(raw, &c) != nil {
			return AffinitySnapshotPage{}, &FieldError{Path: "cursor", Reason: "is not a valid cursor", Kind: ErrReference}
		}
	}
	manualEpoch, e := s.AffinityManualEpoch(ctx)
	if e != nil {
		return AffinitySnapshotPage{}, e
	}
	rows, e := s.Pool.Query(ctx, `with keys as (
 select e.downstream_key_id::text as downstream_key_id,e.prompt_cache_key,e.epoch,
 case when u.id is not null then f.upstream_id::text else '' end as upstream_id,coalesce(u.name,'') as upstream_name,
 coalesce(f.updated_at,e.updated_at) as updated_at,
 coalesce(max(b.last_used_at),e.updated_at) as last_used,
 coalesce(bool_or(bu.id is not null and bm.model_id is not null),false) as has_binding,
 (u.id is not null or coalesce(bool_or(b.source='manual_seed' and bu.id is not null and bm.model_id is not null),false)) as manual
 from conversation_affinity_epochs e
 left join conversation_affinity_fallbacks f on f.downstream_key_id=e.downstream_key_id and f.prompt_cache_key=e.prompt_cache_key
 left join upstreams u on u.id=f.upstream_id and u.archived_at is null
 left join conversation_affinity_bindings b on b.downstream_key_id=e.downstream_key_id and b.prompt_cache_key=e.prompt_cache_key
 left join upstreams bu on bu.id=b.upstream_id and bu.archived_at is null
 left join models bm on bm.model_id=b.resolved_model_id and bm.archived_at is null
 group by e.downstream_key_id,e.prompt_cache_key,e.epoch,f.upstream_id,u.id,u.name,f.updated_at,e.updated_at
)
select downstream_key_id,prompt_cache_key,epoch,upstream_id,upstream_name,updated_at,last_used,manual
from keys
where (upstream_id <> '' or has_binding)
  and (
    $1::bool is null
    or manual < $1
    or (
      manual = $1
      and (
        last_used < $2
        or (
          last_used = $2
          and (downstream_key_id::uuid, prompt_cache_key) > ($3::uuid, $4)
        )
      )
    )
  )
order by manual desc,last_used desc,downstream_key_id,prompt_cache_key
limit $5`, boolCursor(cursor, c.Manual), c.LastUsed, uuidCursor(c.Key), c.Prompt, limit+1)
	if e != nil {
		return AffinitySnapshotPage{}, e
	}
	defer rows.Close()
	page := AffinitySnapshotPage{ManualEpoch: manualEpoch, Keys: []AffinitySnapshotKey{}}
	var pageRows []affinitySnapshotRow
	hasMore := false
	for rows.Next() {
		var row affinitySnapshotRow
		if e := rows.Scan(&row.Key.DownstreamKeyID, &row.Key.PromptCacheKey, &row.Epoch, &row.UpstreamID, &row.UpstreamName, &row.Updated, &row.LastUsed, &row.Manual); e != nil {
			return AffinitySnapshotPage{}, e
		}
		if len(pageRows) == limit {
			hasMore = true
			break
		}
		pageRows = append(pageRows, row)
	}
	if e := rows.Err(); e != nil {
		return AffinitySnapshotPage{}, e
	}
	rows.Close()
	bindings, e := s.affinityBindingsFor(ctx, pageRows)
	if e != nil {
		return AffinitySnapshotPage{}, e
	}
	for _, row := range pageRows {
		k := AffinitySnapshotKey{AffinityKey: row.Key, Epoch: row.Epoch}
		if row.UpstreamID != "" {
			k.Fallback = &AffinityFallback{UpstreamID: row.UpstreamID, UpstreamName: row.UpstreamName, Updated: row.Updated}
		}
		k.Exacts = bindings[row.Key]
		if k.Exacts == nil {
			k.Exacts = []AffinityBinding{}
		}
		page.Keys = append(page.Keys, k)
	}
	if hasMore && len(pageRows) > 0 {
		page.NextCursor = affinityCursorFor(pageRows[len(pageRows)-1])
	}
	// A single page must stay under the protocol's 16 MiB cap. Dropping the
	// tail is cheaper than re-querying and keeps the cursor exact.
	raw, _ := json.Marshal(page)
	for len(raw) > 16<<20 && len(page.Keys) > 1 {
		page.Keys = page.Keys[:len(page.Keys)-1]
		pageRows = pageRows[:len(pageRows)-1]
		page.NextCursor = affinityCursorFor(pageRows[len(pageRows)-1])
		raw, _ = json.Marshal(page)
	}
	return page, nil
}

func affinityCursorFor(row affinitySnapshotRow) string {
	raw, _ := json.Marshal(affinityCursor{Manual: row.Manual, LastUsed: row.LastUsed, Key: row.Key.DownstreamKeyID, Prompt: row.Key.PromptCacheKey})
	return base64.RawURLEncoding.EncodeToString(raw)
}

type affinitySnapshotRow struct {
	Key          AffinityKey
	Epoch        int64
	UpstreamID   string
	UpstreamName string
	Updated      time.Time
	LastUsed     time.Time
	Manual       bool
}

func boolCursor(raw string, v bool) any {
	if raw == "" {
		return nil
	}
	return v
}

func uuidCursor(v string) string {
	if v == "" {
		return "00000000-0000-0000-0000-000000000000"
	}
	return v
}

func (s *Store) affinityBindings(ctx context.Context, key AffinityKey) ([]AffinityBinding, error) {
	rows, e := s.Pool.Query(ctx, `select `+affinityBindingColumns+`
 from conversation_affinity_bindings b join upstreams u on u.id=b.upstream_id
 where b.downstream_key_id=$1 and b.prompt_cache_key=$2 order by b.resolved_model_id`, key.DownstreamKeyID, key.PromptCacheKey)
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	out := []AffinityBinding{}
	for rows.Next() {
		var b AffinityBinding
		var recent []byte
		if e := rows.Scan(&b.ResolvedModelID, &b.RequestedModel, &b.UpstreamID, &b.UpstreamName, &b.Source, &b.Generation, &recent, &b.LastInputTokens, &b.Created, &b.Updated, &b.LastUsed); e != nil {
			return nil, e
		}
		b.RecentUpstreams = []string{}
		_ = json.Unmarshal(recent, &b.RecentUpstreams)
		out = append(out, b)
	}
	return out, rows.Err()
}

// affinityBindingsFor loads the exact buckets for one snapshot page in a single
// query. The page cursor is already closed before this runs, so it cannot hold a
// pool connection while waiting for a second one.
func (s *Store) affinityBindingsFor(ctx context.Context, page []affinitySnapshotRow) (map[AffinityKey][]AffinityBinding, error) {
	out := make(map[AffinityKey][]AffinityBinding, len(page))
	if len(page) == 0 {
		return out, nil
	}
	downstream := make([]string, 0, len(page))
	prompts := make([]string, 0, len(page))
	for _, row := range page {
		downstream = append(downstream, row.Key.DownstreamKeyID)
		prompts = append(prompts, row.Key.PromptCacheKey)
	}
	rows, e := s.Pool.Query(ctx, `select b.downstream_key_id::text,b.prompt_cache_key,`+affinityBindingColumns+`
 from conversation_affinity_bindings b
 join upstreams u on u.id=b.upstream_id and u.archived_at is null
 join models m on m.model_id=b.resolved_model_id and m.archived_at is null
 join unnest($1::uuid[],$2::text[]) as k(downstream_key_id,prompt_cache_key)
   on b.downstream_key_id=k.downstream_key_id and b.prompt_cache_key=k.prompt_cache_key
 order by b.downstream_key_id,b.prompt_cache_key,b.resolved_model_id`, downstream, prompts)
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	for rows.Next() {
		var key AffinityKey
		var b AffinityBinding
		var recent []byte
		if e := rows.Scan(&key.DownstreamKeyID, &key.PromptCacheKey, &b.ResolvedModelID, &b.RequestedModel, &b.UpstreamID, &b.UpstreamName, &b.Source, &b.Generation, &recent, &b.LastInputTokens, &b.Created, &b.Updated, &b.LastUsed); e != nil {
			return nil, e
		}
		b.RecentUpstreams = []string{}
		_ = json.Unmarshal(recent, &b.RecentUpstreams)
		out[key] = append(out[key], b)
	}
	return out, rows.Err()
}

// AffinityStatesFor loads the epoch, fallback and exact buckets for keys a
// caller already holds. The live hub calls it once per tick; it must never be
// called per conversation card. Every requested pair gets an entry: a pair with
// no row reads epoch 0 with no fallback. Unlike affinityBindingsFor, the exact
// buckets keep archived upstreams and models visible (with an empty name), so a
// live card can still show an unavailable target instead of losing the row.
func (s *Store) AffinityStatesFor(ctx context.Context, keys []AffinityKey) (map[AffinityKey]AffinitySnapshotKey, error) {
	out := make(map[AffinityKey]AffinitySnapshotKey, len(keys))
	downstream := make([]string, 0, len(keys))
	prompts := make([]string, 0, len(keys))
	for _, key := range keys {
		if key.DownstreamKeyID == "" || key.PromptCacheKey == "" {
			continue
		}
		// `unnest($1::uuid[])` parses with PostgreSQL's uuid grammar, so the guard
		// matches it: a value the core should never send (non-canonical or urn form)
		// is skipped rather than poisoning the whole batch.
		if !usage.CanonicalUUID(key.DownstreamKeyID, false) {
			continue
		}
		if _, seen := out[key]; seen {
			continue
		}
		out[key] = AffinitySnapshotKey{AffinityKey: key}
		downstream = append(downstream, key.DownstreamKeyID)
		prompts = append(prompts, key.PromptCacheKey)
	}
	if len(out) == 0 {
		return out, nil
	}
	rows, e := s.Pool.Query(ctx, `select k.downstream_key_id::text,k.prompt_cache_key,coalesce(e.epoch,0),f.upstream_id::text,coalesce(u.name,''),f.updated_at
 from unnest($1::uuid[],$2::text[]) as k(downstream_key_id,prompt_cache_key)
 left join conversation_affinity_epochs e on e.downstream_key_id=k.downstream_key_id and e.prompt_cache_key=k.prompt_cache_key
 left join conversation_affinity_fallbacks f on f.downstream_key_id=k.downstream_key_id and f.prompt_cache_key=k.prompt_cache_key
 left join upstreams u on u.id=f.upstream_id and u.archived_at is null`, downstream, prompts)
	if e != nil {
		return nil, e
	}
	for rows.Next() {
		var key AffinityKey
		var epoch int64
		var upstreamID, upstreamName *string
		var updated *time.Time
		if e := rows.Scan(&key.DownstreamKeyID, &key.PromptCacheKey, &epoch, &upstreamID, &upstreamName, &updated); e != nil {
			rows.Close()
			return nil, e
		}
		state := out[key]
		state.AffinityKey = key
		state.Epoch = epoch
		if upstreamID != nil {
			name := ""
			if upstreamName != nil {
				name = *upstreamName
			}
			fallback := &AffinityFallback{UpstreamID: *upstreamID, UpstreamName: name}
			if updated != nil {
				fallback.Updated = *updated
			}
			state.Fallback = fallback
		}
		out[key] = state
	}
	if e := rows.Err(); e != nil {
		rows.Close()
		return nil, e
	}
	rows.Close()
	rows, e = s.Pool.Query(ctx, `select b.downstream_key_id::text,b.prompt_cache_key,b.resolved_model_id,b.requested_model,b.upstream_id::text,coalesce(u.name,''),b.source,b.generation,b.recent_upstreams,b.last_input_tokens,b.created_at,b.updated_at,b.last_used_at
 from conversation_affinity_bindings b
 left join upstreams u on u.id=b.upstream_id and u.archived_at is null
 left join models m on m.model_id=b.resolved_model_id and m.archived_at is null
 join unnest($1::uuid[],$2::text[]) as k(downstream_key_id,prompt_cache_key)
   on b.downstream_key_id=k.downstream_key_id and b.prompt_cache_key=k.prompt_cache_key
 order by b.downstream_key_id,b.prompt_cache_key,b.resolved_model_id`, downstream, prompts)
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	for rows.Next() {
		var key AffinityKey
		var b AffinityBinding
		var recent []byte
		if e := rows.Scan(&key.DownstreamKeyID, &key.PromptCacheKey, &b.ResolvedModelID, &b.RequestedModel, &b.UpstreamID, &b.UpstreamName, &b.Source, &b.Generation, &recent, &b.LastInputTokens, &b.Created, &b.Updated, &b.LastUsed); e != nil {
			return nil, e
		}
		b.RecentUpstreams = []string{}
		_ = json.Unmarshal(recent, &b.RecentUpstreams)
		state, ok := out[key]
		if !ok {
			continue
		}
		state.Exacts = append(state.Exacts, b)
		out[key] = state
	}
	if e := rows.Err(); e != nil {
		return nil, e
	}
	return out, nil
}

// AffinityDetail returns one conversation without requiring the feature.
func (s *Store) AffinityDetail(ctx context.Context, downstreamID, prompt string) (AffinityDetail, error) {
	key, e := affinityPair(downstreamID, prompt)
	if e != nil {
		return AffinityDetail{}, e
	}
	d := AffinityDetail{Key: key}
	// The affinity key itself addresses the conversation, so a key id that does
	// not exist is the only 404; an existing key with no epoch row reads as
	// epoch 0 with no fallback and no bindings. The deep link must resolve for a
	// conversation that has never been observed.
	var exists bool
	if e = s.Pool.QueryRow(ctx, `select exists(select 1 from downstream_api_keys where id=$1)`, key.DownstreamKeyID).Scan(&exists); e != nil {
		return AffinityDetail{}, e
	}
	if !exists {
		return AffinityDetail{}, ErrNotFound
	}
	if e = s.Pool.QueryRow(ctx, `select epoch from conversation_affinity_epochs where downstream_key_id=$1 and prompt_cache_key=$2`, key.DownstreamKeyID, key.PromptCacheKey).Scan(&d.Epoch); errors.Is(e, pgx.ErrNoRows) {
		d.Epoch = 0
		d.Bindings = []AffinityBinding{}
		return d, nil
	} else if e != nil {
		return AffinityDetail{}, e
	}
	d.Fallback, e = scanAffinityFallback(s.Pool.QueryRow(ctx, `select f.upstream_id::text,u.name,f.updated_at from conversation_affinity_fallbacks f join upstreams u on u.id=f.upstream_id where f.downstream_key_id=$1 and f.prompt_cache_key=$2`, key.DownstreamKeyID, key.PromptCacheKey))
	if e != nil {
		return AffinityDetail{}, e
	}
	d.Bindings, e = s.affinityBindings(ctx, key)
	return d, e
}

// BindAffinityFallback is the manual repair operation. It seeds the fallback
// and rebinds every existing exact binding to the same target, bumping each
// generation so stale cores re-resolve.
func (s *Store) BindAffinityFallback(ctx context.Context, downstreamID, prompt, upstreamID string, a Audit) (AffinityDetail, error) {
	key, e := affinityPair(downstreamID, prompt)
	if e != nil {
		return AffinityDetail{}, e
	}
	if _, e = affinityUpstreamID(upstreamID); e != nil {
		return AffinityDetail{}, e
	}
	var detail AffinityDetail
	e = s.mutate(ctx, a, func(tx pgx.Tx) error {
		var exists bool
		if e := tx.QueryRow(ctx, `select exists(select 1 from upstreams where id=$1 and enabled and archived_at is null)`, upstreamID).Scan(&exists); e != nil {
			return e
		}
		if !exists {
			return &FieldError{Path: "upstream_id", Reason: "must reference an enabled, live upstream", Kind: ErrReference}
		}
		if _, e := tx.Exec(ctx, `insert into conversation_affinity_epochs(downstream_key_id,prompt_cache_key,epoch) values($1,$2,1)
 on conflict(downstream_key_id,prompt_cache_key) do update set epoch=conversation_affinity_epochs.epoch+1,updated_at=now()`, key.DownstreamKeyID, key.PromptCacheKey); e != nil {
			return e
		}
		if _, e := tx.Exec(ctx, `insert into conversation_affinity_fallbacks(downstream_key_id,prompt_cache_key,upstream_id) values($1,$2,$3)
 on conflict(downstream_key_id,prompt_cache_key) do update set upstream_id=excluded.upstream_id,updated_at=now()`, key.DownstreamKeyID, key.PromptCacheKey, upstreamID); e != nil {
			return e
		}
		if _, e := tx.Exec(ctx, `update conversation_affinity_bindings set upstream_id=$3,source='manual_seed',generation=generation+1,updated_at=now()
 where downstream_key_id=$1 and prompt_cache_key=$2`, key.DownstreamKeyID, key.PromptCacheKey, upstreamID); e != nil {
			return e
		}
		if e := bumpAffinityManualEpoch(ctx, tx); e != nil {
			return e
		}
		detail, e = affinityDetailTx(ctx, tx, key)
		return e
	})
	return detail, e
}

func affinityDetailTx(ctx context.Context, tx pgx.Tx, key AffinityKey) (AffinityDetail, error) {
	d := AffinityDetail{Key: key}
	if e := tx.QueryRow(ctx, `select epoch from conversation_affinity_epochs where downstream_key_id=$1 and prompt_cache_key=$2`, key.DownstreamKeyID, key.PromptCacheKey).Scan(&d.Epoch); e != nil {
		return AffinityDetail{}, e
	}
	var e error
	d.Fallback, e = scanAffinityFallback(tx.QueryRow(ctx, `select f.upstream_id::text,u.name,f.updated_at from conversation_affinity_fallbacks f join upstreams u on u.id=f.upstream_id where f.downstream_key_id=$1 and f.prompt_cache_key=$2`, key.DownstreamKeyID, key.PromptCacheKey))
	if e != nil {
		return AffinityDetail{}, e
	}
	rows, e := tx.Query(ctx, `select `+affinityBindingColumns+`
 from conversation_affinity_bindings b join upstreams u on u.id=b.upstream_id
 where b.downstream_key_id=$1 and b.prompt_cache_key=$2 order by b.resolved_model_id`, key.DownstreamKeyID, key.PromptCacheKey)
	if e != nil {
		return AffinityDetail{}, e
	}
	defer rows.Close()
	d.Bindings = []AffinityBinding{}
	for rows.Next() {
		var b AffinityBinding
		var recent []byte
		if e := rows.Scan(&b.ResolvedModelID, &b.RequestedModel, &b.UpstreamID, &b.UpstreamName, &b.Source, &b.Generation, &recent, &b.LastInputTokens, &b.Created, &b.Updated, &b.LastUsed); e != nil {
			return AffinityDetail{}, e
		}
		b.RecentUpstreams = []string{}
		_ = json.Unmarshal(recent, &b.RecentUpstreams)
		d.Bindings = append(d.Bindings, b)
	}
	return d, rows.Err()
}

// ClearAffinityFallback removes the manual seed, keeps exact bindings on their
// current upstream, and returns them to automatic source.
func (s *Store) ClearAffinityFallback(ctx context.Context, downstreamID, prompt string, a Audit) (AffinityDetail, error) {
	key, e := affinityPair(downstreamID, prompt)
	if e != nil {
		return AffinityDetail{}, e
	}
	var detail AffinityDetail
	e = s.mutate(ctx, a, func(tx pgx.Tx) error {
		if _, e := tx.Exec(ctx, `insert into conversation_affinity_epochs(downstream_key_id,prompt_cache_key,epoch) values($1,$2,1)
 on conflict(downstream_key_id,prompt_cache_key) do update set epoch=conversation_affinity_epochs.epoch+1,updated_at=now()`, key.DownstreamKeyID, key.PromptCacheKey); e != nil {
			return e
		}
		if _, e := tx.Exec(ctx, `delete from conversation_affinity_fallbacks where downstream_key_id=$1 and prompt_cache_key=$2`, key.DownstreamKeyID, key.PromptCacheKey); e != nil {
			return e
		}
		if _, e := tx.Exec(ctx, `update conversation_affinity_bindings set source='automatic',updated_at=now()
 where downstream_key_id=$1 and prompt_cache_key=$2 and source='manual_seed'`, key.DownstreamKeyID, key.PromptCacheKey); e != nil {
			return e
		}
		if e := bumpAffinityManualEpoch(ctx, tx); e != nil {
			return e
		}
		var err error
		detail, err = affinityDetailTx(ctx, tx, key)
		return err
	})
	return detail, e
}

// ResetAffinity forgets the conversation entirely and advances its binding
// epoch. The epoch row is retained so a pre-reset observation can never revive
// a cleared binding. A request with the same prompt cache key starts over.
func (s *Store) ResetAffinity(ctx context.Context, downstreamID, prompt string, a Audit) (AffinityDetail, error) {
	key, e := affinityPair(downstreamID, prompt)
	if e != nil {
		return AffinityDetail{}, e
	}
	var detail AffinityDetail
	e = s.mutate(ctx, a, func(tx pgx.Tx) error {
		if _, e := tx.Exec(ctx, `insert into conversation_affinity_epochs(downstream_key_id,prompt_cache_key,epoch) values($1,$2,1)
 on conflict(downstream_key_id,prompt_cache_key) do update set epoch=conversation_affinity_epochs.epoch+1,updated_at=now()`, key.DownstreamKeyID, key.PromptCacheKey); e != nil {
			return e
		}
		if _, e := tx.Exec(ctx, `delete from conversation_affinity_fallbacks where downstream_key_id=$1 and prompt_cache_key=$2`, key.DownstreamKeyID, key.PromptCacheKey); e != nil {
			return e
		}
		if _, e := tx.Exec(ctx, `delete from conversation_affinity_bindings where downstream_key_id=$1 and prompt_cache_key=$2`, key.DownstreamKeyID, key.PromptCacheKey); e != nil {
			return e
		}
		if e := bumpAffinityManualEpoch(ctx, tx); e != nil {
			return e
		}
		detail, e = affinityDetailTx(ctx, tx, key)
		return e
	})
	return detail, e
}

// AffinityEnabled resolves the stored switch against its compiled default.
func (s *Store) AffinityEnabled(ctx context.Context) (bool, error) {
	var raw []byte
	e := s.Pool.QueryRow(ctx, `select value from feature_states where key='routing.conversation_affinity'`).Scan(&raw)
	if errors.Is(e, pgx.ErrNoRows) {
		return true, nil
	}
	if e != nil {
		return false, e
	}
	var enabled bool
	if e = json.Unmarshal(raw, &enabled); e != nil {
		return false, e
	}
	return enabled, nil
}

// PruneAffinity removes only automatic exact bindings whose last use is older
// than 30 days. Fallback and manual_seed rows never expire automatically.
func (s *Store) PruneAffinity(ctx context.Context, now time.Time, limit int) (int64, error) {
	if limit <= 0 || limit > 10000 {
		limit = 1000
	}
	// Observations are idempotency ledgers, not history. Keep enough rows to
	// deduplicate a retried observe, then release the storage.
	obs, e := s.Pool.Exec(ctx, `delete from conversation_affinity_observations where ctid in (
 select ctid from conversation_affinity_observations
 where created_at < $1
 order by created_at limit $2 for update skip locked)`, now.Add(-7*24*time.Hour), limit)
	if e != nil {
		return 0, e
	}
	tag, e := s.Pool.Exec(ctx, `delete from conversation_affinity_bindings where ctid in (
 select ctid from conversation_affinity_bindings
 where source='automatic' and last_used_at < $1
 order by last_used_at limit $2 for update skip locked)`, now.Add(-30*24*time.Hour), limit)
	if e != nil {
		return 0, e
	}
	// Epoch rows are fencing state, not history. Keep them long enough to
	// reject observations retried after the 7-day ledger window, then remove
	// rows that no longer own a fallback or an exact binding.
	epochs, e := s.Pool.Exec(ctx, `delete from conversation_affinity_epochs where ctid in (
 select e.ctid from conversation_affinity_epochs e
 where e.updated_at < $1
   and not exists (select 1 from conversation_affinity_fallbacks f
     where f.downstream_key_id=e.downstream_key_id and f.prompt_cache_key=e.prompt_cache_key)
   and not exists (select 1 from conversation_affinity_bindings b
     where b.downstream_key_id=e.downstream_key_id and b.prompt_cache_key=e.prompt_cache_key)
 order by e.updated_at limit $2 for update skip locked)`, now.Add(-37*24*time.Hour), limit)
	if e != nil {
		return 0, e
	}
	return obs.RowsAffected() + tag.RowsAffected() + epochs.RowsAffected(), nil
}
