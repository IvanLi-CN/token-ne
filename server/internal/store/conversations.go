package store

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"math"
	"math/big"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/usage"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// Conversation is one durable conversation keyed by (downstream_key_id,
// session_key). Gateway usage facts accumulate on the row; an optional OMP
// report merges client metadata into the same entity. It never carries request
// or response content.
type Conversation struct {
	ID                  string
	DownstreamKeyID     string
	SessionKey          string
	Source              string
	ClientName          *string
	ClientVersion       *string
	Title               *string
	TitleSource         *string
	Cwd                 *string
	ProjectLabel        *string
	OmpSessionID        *string
	ParentSession       *string
	ForkTrigger         *string
	AgentKind           *string
	AgentName           *string
	Model               *string
	Provider            *string
	ThinkingLevel       *string
	Models              []string
	Status              string
	StartedAt           *time.Time
	LastActivityAt      *time.Time
	EndedAt             *time.Time
	FirstRequestAt      *time.Time
	LastRequestAt       *time.Time
	PluginReportedAt    *time.Time
	Requests            int64
	SuccessRequests     int64
	FailureRequests     int64
	CostKnownRequests   int64
	CostUnknownRequests int64
	TotalTokens         int64
	InputTokens         int64
	CachedInputTokens   int64
	CacheWriteTokens    int64
	OutputTokens        int64
	ReasoningTokens     int64
	CostUSD             *float64
	Metadata            json.RawMessage
	CreatedAt           time.Time
	UpdatedAt           time.Time
}

// ConversationReport is the metadata snapshot an optional OMP plugin reports.
// Only metadata is accepted; prompt and response content never enter this type.
type ConversationReport struct {
	OmpSessionID   string
	ClientName     *string
	ClientVersion  *string
	Title          *string
	TitleSource    *string
	Cwd            *string
	ProjectLabel   *string
	ParentSession  *string
	ForkTrigger    *string
	AgentKind      *string
	AgentName      *string
	Model          *string
	Provider       *string
	ThinkingLevel  *string
	Status         string
	StartedAt      *time.Time
	LastActivityAt *time.Time
	EndedAt        *time.Time
	Metadata       json.RawMessage
}

// ConversationFilter is the read filter of the persistent conversation list.
type ConversationFilter struct {
	From     *time.Time
	To       *time.Time
	Statuses []string
	Source   string
	Model    string
	Query    string
	Sort     string
	Limit    int
	Cursor   string
}

// ConversationPage is one keyset page of durable conversations.
type ConversationPage struct {
	Conversations []Conversation
	NextCursor    string
}

const conversationColumns = `id::text, downstream_key_id::text, session_key, source,
 client_name, client_version, title, title_source, cwd, project_label,
 omp_session_id::text, parent_session, fork_trigger, agent_kind, agent_name,
 model, provider, thinking_level, models, status,
 started_at, last_activity_at, ended_at, first_request_at, last_request_at, plugin_reported_at,
 requests, success_requests, failure_requests, cost_known_requests, cost_unknown_requests,
 total_tokens, input_tokens, cached_input_tokens, cache_write_tokens, output_tokens, reasoning_tokens,
 cost_usd::float8, metadata, created_at, updated_at`

func scanConversation(row pgx.CollectableRow) (Conversation, error) {
	var v Conversation
	var metadata []byte
	err := row.Scan(
		&v.ID, &v.DownstreamKeyID, &v.SessionKey, &v.Source,
		&v.ClientName, &v.ClientVersion, &v.Title, &v.TitleSource, &v.Cwd, &v.ProjectLabel,
		&v.OmpSessionID, &v.ParentSession, &v.ForkTrigger, &v.AgentKind, &v.AgentName,
		&v.Model, &v.Provider, &v.ThinkingLevel, &v.Models, &v.Status,
		&v.StartedAt, &v.LastActivityAt, &v.EndedAt, &v.FirstRequestAt, &v.LastRequestAt, &v.PluginReportedAt,
		&v.Requests, &v.SuccessRequests, &v.FailureRequests, &v.CostKnownRequests, &v.CostUnknownRequests,
		&v.TotalTokens, &v.InputTokens, &v.CachedInputTokens, &v.CacheWriteTokens, &v.OutputTokens, &v.ReasoningTokens,
		&v.CostUSD, &metadata, &v.CreatedAt, &v.UpdatedAt,
	)
	if len(metadata) == 0 {
		v.Metadata = json.RawMessage("{}")
	} else {
		v.Metadata = append(json.RawMessage(nil), metadata...)
	}
	if v.Models == nil {
		v.Models = []string{}
	}
	return v, err
}

type conversationUsageRow struct {
	ID                  string    `json:"id"`
	DownstreamKeyID     string    `json:"downstream_key_id"`
	SessionKey          string    `json:"session_key"`
	Model               *string   `json:"model"`
	Models              []string  `json:"models"`
	Requests            int64     `json:"requests"`
	SuccessRequests     int64     `json:"success_requests"`
	FailureRequests     int64     `json:"failure_requests"`
	CostKnownRequests   int64     `json:"cost_known_requests"`
	CostUnknownRequests int64     `json:"cost_unknown_requests"`
	TotalTokens         int64     `json:"total_tokens"`
	InputTokens         int64     `json:"input_tokens"`
	CachedInputTokens   int64     `json:"cached_input_tokens"`
	CacheWriteTokens    int64     `json:"cache_write_tokens"`
	OutputTokens        int64     `json:"output_tokens"`
	ReasoningTokens     int64     `json:"reasoning_tokens"`
	CostUSD             *string   `json:"cost_usd"`
	FirstOccurredAt     time.Time `json:"first_occurred_at"`
	LastOccurredAt      time.Time `json:"last_occurred_at"`
}

const conversationUpsert = `
insert into conversations (
 id, downstream_key_id, session_key, model, models, status,
 started_at, last_activity_at, first_request_at, last_request_at,
 requests, success_requests, failure_requests, cost_known_requests, cost_unknown_requests,
 total_tokens, input_tokens, cached_input_tokens, cache_write_tokens, output_tokens, reasoning_tokens, cost_usd
)
select e.id, e.downstream_key_id, e.session_key, e.model, coalesce(e.models, '{}'::text[]), 'active',
 e.first_occurred_at, e.last_occurred_at, e.first_occurred_at, e.last_occurred_at,
 e.requests, e.success_requests, e.failure_requests, e.cost_known_requests, e.cost_unknown_requests,
 coalesce(e.total_tokens, 0), coalesce(e.input_tokens, 0), coalesce(e.cached_input_tokens, 0),
 coalesce(e.cache_write_tokens, 0), coalesce(e.output_tokens, 0), coalesce(e.reasoning_tokens, 0),
 e.cost_usd
from jsonb_to_recordset($1::jsonb) as e (
 id uuid, downstream_key_id uuid, session_key text, model text, models text[],
 requests bigint, success_requests bigint, failure_requests bigint,
 cost_known_requests bigint, cost_unknown_requests bigint,
 total_tokens bigint, input_tokens bigint, cached_input_tokens bigint, cache_write_tokens bigint,
 output_tokens bigint, reasoning_tokens bigint, cost_usd numeric(14,6),
 first_occurred_at timestamptz, last_occurred_at timestamptz
)
on conflict (downstream_key_id, session_key) do update set
 model = case
   when conversations.last_request_at is null or excluded.last_request_at >= conversations.last_request_at
     then coalesce(excluded.model, conversations.model)
   else conversations.model
 end,
 models = array(
   select distinct m from unnest(conversations.models || excluded.models) as m
   where m is not null and m <> '' order by m
 ),
 status = case
   when conversations.last_request_at is null
     or excluded.last_request_at > coalesce(conversations.ended_at, conversations.plugin_reported_at, conversations.last_request_at)
     then 'active'
   when excluded.last_request_at >= conversations.last_request_at and conversations.status <> 'ended'
     then 'active'
   else conversations.status
 end,
 ended_at = case
   when conversations.last_request_at is null
     or excluded.last_request_at > coalesce(conversations.ended_at, conversations.plugin_reported_at, conversations.last_request_at)
     then null
   else conversations.ended_at
 end,
 started_at = least(conversations.started_at, excluded.started_at),
 last_activity_at = greatest(conversations.last_activity_at, excluded.last_activity_at),
 first_request_at = least(conversations.first_request_at, excluded.first_request_at),
 last_request_at = greatest(conversations.last_request_at, excluded.last_request_at),
 requests = conversations.requests + excluded.requests,
 success_requests = conversations.success_requests + excluded.success_requests,
 failure_requests = conversations.failure_requests + excluded.failure_requests,
 cost_known_requests = conversations.cost_known_requests + excluded.cost_known_requests,
 cost_unknown_requests = conversations.cost_unknown_requests + excluded.cost_unknown_requests,
 total_tokens = conversations.total_tokens + excluded.total_tokens,
 input_tokens = conversations.input_tokens + excluded.input_tokens,
 cached_input_tokens = conversations.cached_input_tokens + excluded.cached_input_tokens,
 cache_write_tokens = conversations.cache_write_tokens + excluded.cache_write_tokens,
 output_tokens = conversations.output_tokens + excluded.output_tokens,
 reasoning_tokens = conversations.reasoning_tokens + excluded.reasoning_tokens,
 cost_usd = case
   when conversations.cost_usd is null and excluded.cost_usd is null then null
   else coalesce(conversations.cost_usd, 0) + coalesce(excluded.cost_usd, 0)
 end,
 updated_at = now()`

// upsertConversationsTx folds the newly inserted terminal events into their
// durable conversation rows in the same transaction as usage_events. Only rows
// returned by the insert (result.Inserted) reach here, so a replayed event never
// double counts.
func upsertConversationsTx(ctx context.Context, tx pgx.Tx, events []usage.AcceptedEvent) error {
	if len(events) == 0 {
		return nil
	}
	rows, keys, err := buildConversationUsageRows(events)
	if err != nil {
		return err
	}
	if len(rows) == 0 {
		return nil
	}
	if err = lockConversationSessionsTx(ctx, tx, keys); err != nil {
		return err
	}
	data, err := json.Marshal(rows)
	if err != nil {
		return err
	}
	if _, err = tx.Exec(ctx, conversationUpsert, data); err != nil {
		return err
	}
	// A plugin may have reported before the first request. Merge the staged
	// report into rows that have never received metadata yet; later reports
	// update through SaveConversationReport.
	return mergeConversationReportsTx(ctx, tx, keys, true)
}

// lockConversationSessionsTx serializes report staging and ingest creation for
// the same session key. Without it, READ COMMITTED lets both transactions miss
// each other's uncommitted row and leave a staged report permanently unmerged.
func lockConversationSessionsTx(ctx context.Context, tx pgx.Tx, sessionKeys []string) error {
	if len(sessionKeys) == 0 {
		return nil
	}
	keys := append([]string(nil), sessionKeys...)
	sort.Strings(keys)
	previous := ""
	for _, key := range keys {
		if key == previous {
			continue
		}
		previous = key
		if _, err := tx.Exec(ctx, `select pg_advisory_xact_lock(hashtextextended($1, 0))`, key); err != nil {
			return err
		}
	}
	return nil
}

// buildConversationUsageRows aggregates events by their durable conversation
// key before the single INSERT ... ON CONFLICT statement. PostgreSQL rejects a
// command that affects the same conflict key twice, so one usage batch with
// several events for one conversation must produce exactly one row.
func buildConversationUsageRows(events []usage.AcceptedEvent) ([]conversationUsageRow, []string, error) {
	type aggregate struct {
		row     conversationUsageRow
		first   time.Time
		last    time.Time
		modelAt time.Time
		models  map[string]bool
		cost    *big.Rat
		hasCost bool
	}
	aggregates := make(map[string]*aggregate, len(events))
	keys := make([]string, 0, len(events))
	keySeen := map[string]bool{}
	for _, obs := range events {
		e := obs.Event
		if e.DownstreamKeyID == nil || strings.TrimSpace(*e.DownstreamKeyID) == "" {
			continue
		}
		if e.PromptCacheKey == nil {
			continue
		}
		prompt := usage.NormalizePromptCacheKey(e.PromptCacheKey)
		if prompt == nil || *prompt == "" {
			continue
		}
		model := e.ResolvedModel
		if model == nil || strings.TrimSpace(*model) == "" {
			model = e.RequestedModel
		}
		occurred := e.OccurredAt.UTC()
		key := *e.DownstreamKeyID + "\x00" + *prompt
		agg := aggregates[key]
		if agg == nil {
			agg = &aggregate{
				row: conversationUsageRow{
					ID: uuid.NewString(), DownstreamKeyID: *e.DownstreamKeyID, SessionKey: *prompt,
				},
				first: occurred, last: occurred, models: map[string]bool{},
			}
			aggregates[key] = agg
		}
		if occurred.Before(agg.first) {
			agg.first = occurred
		}
		if occurred.After(agg.last) {
			agg.last = occurred
		}
		if model != nil && strings.TrimSpace(*model) != "" {
			agg.models[*model] = true
			if agg.row.Model == nil || occurred.After(agg.modelAt) {
				m := *model
				agg.row.Model = &m
				agg.modelAt = occurred
			}
		}
		success := int64(0)
		if e.Outcome == "success" {
			success = 1
		}
		known := int64(0)
		if obs.Cost != nil {
			known = 1
			cost, ok := new(big.Rat).SetString(strings.TrimSpace(*obs.Cost))
			if !ok {
				return nil, nil, fmt.Errorf("invalid conversation cost_usd %q", *obs.Cost)
			}
			if agg.cost == nil {
				agg.cost = new(big.Rat)
			}
			agg.cost.Add(agg.cost, cost)
			agg.hasCost = true
		}
		agg.row.Requests++
		agg.row.SuccessRequests += success
		agg.row.FailureRequests += 1 - success
		agg.row.CostKnownRequests += known
		agg.row.CostUnknownRequests += 1 - known
		agg.row.TotalTokens += int64Value(e.TotalTokens)
		agg.row.InputTokens += int64Value(e.InputTokens)
		agg.row.CachedInputTokens += int64Value(e.CachedInputTokens)
		agg.row.CacheWriteTokens += int64Value(e.CacheWriteTokens)
		agg.row.OutputTokens += int64Value(e.OutputTokens)
		agg.row.ReasoningTokens += int64Value(e.ReasoningTokens)
		if !keySeen[*prompt] {
			keySeen[*prompt] = true
			keys = append(keys, *prompt)
		}
	}
	rows := make([]conversationUsageRow, 0, len(aggregates))
	for _, agg := range aggregates {
		row := agg.row
		row.FirstOccurredAt = agg.first
		row.LastOccurredAt = agg.last
		row.Models = make([]string, 0, len(agg.models))
		for model := range agg.models {
			row.Models = append(row.Models, model)
		}
		sort.Strings(row.Models)
		if agg.hasCost {
			value := agg.cost.FloatString(6)
			row.CostUSD = &value
		}
		rows = append(rows, row)
	}
	sort.Slice(rows, func(i, j int) bool {
		if rows[i].DownstreamKeyID != rows[j].DownstreamKeyID {
			return rows[i].DownstreamKeyID < rows[j].DownstreamKeyID
		}
		return rows[i].SessionKey < rows[j].SessionKey
	})
	return rows, keys, nil
}

func int64Value(v *int64) int64 {
	if v == nil {
		return 0
	}
	return *v
}

func mergeConversationReportsTx(ctx context.Context, tx pgx.Tx, sessionKeys []string, onlyStaged bool) error {
	if len(sessionKeys) == 0 {
		return nil
	}
	uuidKeys := make([]string, 0, len(sessionKeys))
	for _, key := range sessionKeys {
		parsed, err := uuid.Parse(key)
		if err != nil {
			continue
		}
		uuidKeys = append(uuidKeys, parsed.String())
	}
	if len(uuidKeys) == 0 {
		return nil
	}
	condition := ""
	if onlyStaged {
		condition = " and c.plugin_reported_at is null"
	}
	_, err := tx.Exec(ctx, `
update conversations c
set source = 'omp',
 omp_session_id = r.omp_session_id,
 client_name = coalesce(r.client_name, c.client_name),
 client_version = coalesce(r.client_version, c.client_version),
 title = coalesce(r.title, c.title),
 title_source = coalesce(r.title_source, c.title_source),
 cwd = coalesce(r.cwd, c.cwd),
 project_label = coalesce(r.project_label, c.project_label),
 parent_session = coalesce(r.parent_session, c.parent_session),
 fork_trigger = coalesce(r.fork_trigger, c.fork_trigger),
 agent_kind = coalesce(r.agent_kind, c.agent_kind),
 agent_name = coalesce(r.agent_name, c.agent_name),
 model = coalesce(r.model, c.model),
 provider = coalesce(r.provider, c.provider),
 thinking_level = coalesce(r.thinking_level, c.thinking_level),
 models = case
   when r.model is null or r.model = '' or r.model = any(c.models) then c.models
   else array_append(c.models, r.model)
 end,
 status = case
   when c.last_request_at is not null and c.last_request_at > coalesce(r.last_activity_at, r.reported_at) then 'active'
   else r.status
 end,
 ended_at = case
   when c.last_request_at is not null and c.last_request_at > coalesce(r.last_activity_at, r.reported_at) then null
   when r.status = 'ended' then coalesce(r.ended_at, c.ended_at, r.reported_at)
   else null
 end,
 started_at = least(c.started_at, r.started_at),
 last_activity_at = greatest(c.last_activity_at, r.last_activity_at, r.reported_at, c.last_request_at),
 metadata = c.metadata || r.metadata,
 plugin_reported_at = r.reported_at,
 updated_at = now()
from conversation_reports r
where r.omp_session_id = any($2::uuid[])
 and r.omp_session_id::text = c.session_key
 and c.session_key = any($1::text[])`+condition, sessionKeys, uuidKeys)
	return err
}

// SaveConversationReport stores the latest metadata snapshot for one OMP
// session and merges it into every conversation row whose session key matches
// the OMP session id. It never creates a conversation row: a report without a
// matching usage row stays staged.
func (s *Store) SaveConversationReport(ctx context.Context, r ConversationReport) error {
	parsedSessionID, err := uuid.Parse(r.OmpSessionID)
	if err != nil {
		return &FieldError{Path: "omp_session_id", Reason: "must be a canonical UUID"}
	}
	r.OmpSessionID = parsedSessionID.String()
	metadata := r.Metadata
	if len(metadata) == 0 {
		metadata = json.RawMessage("{}")
	}
	status := r.Status
	if status == "" {
		status = "active"
	}
	var endedAt *time.Time
	if status == "ended" {
		if r.EndedAt != nil {
			endedAt = r.EndedAt
		} else {
			now := time.Now().UTC()
			endedAt = &now
		}
	}
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return normalize(err)
	}
	defer tx.Rollback(ctx)
	if err = lockConversationSessionsTx(ctx, tx, []string{r.OmpSessionID}); err != nil {
		return normalize(err)
	}
	_, err = tx.Exec(ctx, `
insert into conversation_reports (
 omp_session_id, client_name, client_version, title, title_source, cwd, project_label,
 parent_session, fork_trigger, agent_kind, agent_name, model, provider, thinking_level,
 status, started_at, last_activity_at, ended_at, metadata, reported_at
) values ($1::uuid,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19::jsonb,now())
on conflict (omp_session_id) do update set
 client_name = excluded.client_name, client_version = excluded.client_version,
 title = excluded.title, title_source = excluded.title_source,
 cwd = excluded.cwd, project_label = excluded.project_label,
 parent_session = excluded.parent_session, fork_trigger = excluded.fork_trigger,
 agent_kind = excluded.agent_kind, agent_name = excluded.agent_name,
 model = excluded.model, provider = excluded.provider, thinking_level = excluded.thinking_level,
 status = excluded.status, started_at = excluded.started_at,
 last_activity_at = excluded.last_activity_at, ended_at = excluded.ended_at,
 metadata = excluded.metadata, reported_at = now()`,
		r.OmpSessionID, r.ClientName, r.ClientVersion, r.Title, r.TitleSource, r.Cwd, r.ProjectLabel,
		r.ParentSession, r.ForkTrigger, r.AgentKind, r.AgentName, r.Model, r.Provider, r.ThinkingLevel,
		status, r.StartedAt, r.LastActivityAt, endedAt, string(metadata))
	if err != nil {
		return normalize(err)
	}
	if err = mergeConversationReportsTx(ctx, tx, []string{r.OmpSessionID}, false); err != nil {
		return normalize(err)
	}
	return normalize(tx.Commit(ctx))
}

// StagedConversationReports reports which plugin snapshots are still waiting
// for a usage row. A report row remains after merging so it can enrich a
// conversation created later for another downstream key; it is staged only
// while no conversation row has linked that report yet.
func (s *Store) StagedConversationReports(ctx context.Context, ompSessionIDs []string) (map[string]bool, error) {
	out := make(map[string]bool, len(ompSessionIDs))
	if len(ompSessionIDs) == 0 {
		return out, nil
	}
	ids := make([]string, 0, len(ompSessionIDs))
	for _, raw := range ompSessionIDs {
		parsed, err := uuid.Parse(raw)
		if err != nil {
			continue
		}
		ids = append(ids, parsed.String())
	}
	if len(ids) == 0 {
		return out, nil
	}
	rows, err := s.Pool.Query(ctx, `
select r.omp_session_id::text
from conversation_reports r
where r.omp_session_id = any($1::uuid[])
  and not exists (
    select 1 from conversations c
    where c.session_key = r.omp_session_id::text
      and c.plugin_reported_at is not null
  )`, ids)
	if err != nil {
		return nil, normalize(err)
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		if err = rows.Scan(&id); err != nil {
			return nil, normalize(err)
		}
		out[strings.ToLower(id)] = true
	}
	if err = rows.Err(); err != nil {
		return nil, normalize(err)
	}
	return out, nil
}

// StagedConversationReport reports whether a plugin snapshot for this OMP
// session id is waiting for a usage row. It lets the detail view distinguish a
// report that has not linked yet from a conversation that never had one.
func (s *Store) StagedConversationReport(ctx context.Context, ompSessionID string) (bool, error) {
	parsed, err := uuid.Parse(ompSessionID)
	if err != nil {
		return false, nil
	}
	canonical := parsed.String()
	staged, err := s.StagedConversationReports(ctx, []string{canonical})
	if err != nil {
		return false, err
	}
	return staged[canonical], nil
}

// Conversations lists durable conversations with filters, sort and keyset
// pagination. The store refuses malformed cursors with a field error.
func (s *Store) Conversations(ctx context.Context, f ConversationFilter) (ConversationPage, error) {
	sort := f.Sort
	if sort == "" {
		sort = "last_activity"
	}
	limit := f.Limit
	if limit < 1 {
		limit = 20
	}
	if limit > 100 {
		limit = 100
	}
	where := []string{"true"}
	args := []any{}
	arg := func(v any) string {
		args = append(args, v)
		return fmt.Sprintf("$%d", len(args))
	}
	if f.From != nil {
		where = append(where, "last_activity_at >= "+arg(*f.From))
	}
	if f.To != nil {
		where = append(where, "last_activity_at < "+arg(*f.To))
	}
	if len(f.Statuses) > 0 {
		where = append(where, "status = any("+arg(f.Statuses)+"::text[])")
	}
	if f.Source != "" {
		where = append(where, "source = "+arg(f.Source))
	}
	if f.Model != "" {
		p := arg(f.Model)
		where = append(where, "(model = "+p+" or models @> ARRAY["+p+"]::text[])")
	}
	if q := strings.TrimSpace(f.Query); q != "" {
		pattern := "%" + escapeLike(q) + "%"
		p := arg(pattern)
		where = append(where, "(coalesce(title,'') ilike "+p+" or coalesce(cwd,'') ilike "+p+" or session_key ilike "+p+" or coalesce(project_label,'') ilike "+p+")")
	}
	cursor, err := decodeConversationCursor(f.Cursor)
	if err != nil {
		return ConversationPage{}, err
	}
	if cursor != nil {
		if cursor.Sort != sort {
			return ConversationPage{}, &FieldError{Path: "cursor", Reason: "must be a cursor returned by this endpoint"}
		}
		idArg := arg(cursor.ID)
		switch sort {
		case "last_activity":
			t, e := time.Parse(time.RFC3339Nano, cursor.Value)
			if e != nil {
				return ConversationPage{}, invalidConversationCursor()
			}
			v := arg(t)
			where = append(where, "(last_activity_at, id) < ("+v+"::timestamptz, "+idArg+"::uuid)")
		case "created_at":
			t, e := time.Parse(time.RFC3339Nano, cursor.Value)
			if e != nil {
				return ConversationPage{}, invalidConversationCursor()
			}
			v := arg(t)
			where = append(where, "(created_at, id) < ("+v+"::timestamptz, "+idArg+"::uuid)")
		case "tokens":
			n, e := strconv.ParseInt(cursor.Value, 10, 64)
			if e != nil {
				return ConversationPage{}, invalidConversationCursor()
			}
			v := arg(n)
			where = append(where, "(total_tokens, id) < ("+v+"::bigint, "+idArg+"::uuid)")
		case "cost":
			value, e := strconv.ParseFloat(cursor.Value, 64)
			if e != nil || math.IsNaN(value) || math.IsInf(value, 0) {
				return ConversationPage{}, invalidConversationCursor()
			}
			v := arg(strconv.FormatFloat(value, 'f', -1, 64))
			where = append(where, "(coalesce(cost_usd, -1), id) < ("+v+"::numeric, "+idArg+"::uuid)")
		default:
			return ConversationPage{}, &FieldError{Path: "sort", Reason: "must be last_activity, cost, tokens or created_at"}
		}
	}
	orderCol := "last_activity_at"
	switch sort {
	case "created_at":
		orderCol = "created_at"
	case "tokens":
		orderCol = "total_tokens"
	case "cost":
		orderCol = "coalesce(cost_usd, -1)"
	case "last_activity":
	default:
		return ConversationPage{}, &FieldError{Path: "sort", Reason: "must be last_activity, cost, tokens or created_at"}
	}
	limitArg := arg(limit + 1)
	rows, err := s.Pool.Query(ctx, `select `+conversationColumns+` from conversations
 where `+strings.Join(where, " and ")+`
 order by `+orderCol+` desc, id desc limit `+limitArg, args...)
	if err != nil {
		return ConversationPage{}, normalize(err)
	}
	list, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (Conversation, error) {
		v, e := scanConversation(row)
		if e != nil {
			return v, e
		}
		v.CreatedAt = v.CreatedAt.UTC()
		v.UpdatedAt = v.UpdatedAt.UTC()
		return v, e
	})
	if err != nil {
		return ConversationPage{}, normalize(err)
	}
	page := ConversationPage{Conversations: list}
	if len(list) > limit {
		page.Conversations = list[:limit]
		last := page.Conversations[len(page.Conversations)-1]
		page.NextCursor = encodeConversationCursor(sort, last)
	}
	if page.Conversations == nil {
		page.Conversations = []Conversation{}
	}
	return page, nil
}

// Conversation returns one durable conversation by its unique key.
func (s *Store) Conversation(ctx context.Context, downstreamKeyID, sessionKey string) (Conversation, error) {
	rows, err := s.Pool.Query(ctx, `select `+conversationColumns+` from conversations
 where downstream_key_id = $1::uuid and session_key = $2`, downstreamKeyID, sessionKey)
	if err != nil {
		return Conversation{}, normalize(err)
	}
	list, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (Conversation, error) {
		v, e := scanConversation(row)
		if e != nil {
			return v, e
		}
		v.CreatedAt = v.CreatedAt.UTC()
		v.UpdatedAt = v.UpdatedAt.UTC()
		return v, e
	})
	if err != nil {
		return Conversation{}, normalize(err)
	}
	if len(list) == 0 {
		return Conversation{}, ErrNotFound
	}
	return list[0], nil
}

// AdvanceConversationStatuses applies the status machine: plugin-reported
// sessions become idle after idleAfter and ended after endAfter; gateway-only
// sessions only become idle and are never inferred as ended.
func (s *Store) AdvanceConversationStatuses(ctx context.Context, now time.Time, idleAfter, endAfter time.Duration) (int64, error) {
	if idleAfter <= 0 {
		idleAfter = 5 * time.Minute
	}
	if endAfter <= 0 {
		endAfter = 30 * time.Minute
	}
	var total int64
	tag, err := s.Pool.Exec(ctx, `
update conversations set status = 'ended', ended_at = coalesce(ended_at, $1), updated_at = $1
where status <> 'ended' and plugin_reported_at is not null
 and coalesce(last_activity_at, updated_at) < $1::timestamptz - ($2::bigint * interval '1 second')`, now, int64(endAfter/time.Second))
	if err != nil {
		return 0, normalize(err)
	}
	total += tag.RowsAffected()
	tag, err = s.Pool.Exec(ctx, `
update conversations set status = 'idle', updated_at = $1
where status = 'active'
 and coalesce(last_activity_at, updated_at) < $1::timestamptz - ($2::bigint * interval '1 second')`, now, int64(idleAfter/time.Second))
	if err != nil {
		return total, normalize(err)
	}
	total += tag.RowsAffected()
	return total, nil
}

// PruneConversations deletes conversations whose last activity predates cutoff
// and staged reports that are no longer linked to any conversation.
func (s *Store) PruneConversations(ctx context.Context, cutoff time.Time, limit int) (int64, error) {
	if limit < 1 {
		limit = 1000
	}
	var total int64
	tag, err := s.Pool.Exec(ctx, `
delete from conversations where id in (
 select id from conversations
 where coalesce(last_activity_at, created_at) < $1
 order by coalesce(last_activity_at, created_at) limit $2 for update skip locked
)`, cutoff, limit)
	if err != nil {
		return 0, normalize(err)
	}
	total += tag.RowsAffected()
	tag, err = s.Pool.Exec(ctx, `
delete from conversation_reports r where r.omp_session_id in (
 select r2.omp_session_id from conversation_reports r2
 where r2.reported_at < $1
   and not exists (
     select 1 from conversations c
     where c.session_key = r2.omp_session_id::text
       and c.plugin_reported_at is not null
   )
 order by r2.reported_at limit $2 for update skip locked
)`, cutoff, limit)
	if err != nil {
		return total, normalize(err)
	}
	total += tag.RowsAffected()
	return total, nil
}

type conversationCursor struct {
	Sort  string `json:"s"`
	Value string `json:"v"`
	ID    string `json:"id"`
}

func invalidConversationCursor() error {
	return &FieldError{Path: "cursor", Reason: "must be a cursor returned by this endpoint"}
}

func encodeConversationCursor(sort string, c Conversation) string {
	value := ""
	switch sort {
	case "last_activity":
		if c.LastActivityAt != nil {
			value = c.LastActivityAt.UTC().Format(time.RFC3339Nano)
		} else {
			value = c.CreatedAt.UTC().Format(time.RFC3339Nano)
		}
	case "created_at":
		value = c.CreatedAt.UTC().Format(time.RFC3339Nano)
	case "tokens":
		value = strconv.FormatInt(c.TotalTokens, 10)
	case "cost":
		if c.CostUSD == nil {
			value = "-1"
		} else {
			value = strconv.FormatFloat(*c.CostUSD, 'f', -1, 64)
		}
	}
	raw, _ := json.Marshal(conversationCursor{Sort: sort, Value: value, ID: c.ID})
	return base64.RawURLEncoding.EncodeToString(raw)
}

func decodeConversationCursor(raw string) (*conversationCursor, error) {
	if raw == "" {
		return nil, nil
	}
	if len(raw) > 512 {
		return nil, invalidConversationCursor()
	}
	b, err := base64.RawURLEncoding.DecodeString(raw)
	if err != nil {
		return nil, invalidConversationCursor()
	}
	var c conversationCursor
	if err = json.Unmarshal(b, &c); err != nil {
		return nil, invalidConversationCursor()
	}
	if c.Sort == "" || c.Value == "" || !usage.CanonicalUUID(c.ID, false) {
		return nil, invalidConversationCursor()
	}
	return &c, nil
}

// ValidateConversationCursor checks the opaque cursor and its sort binding
// before a live topic turns it into a store query. Live topic params are
// parsed once at subscribe time, so a bad cursor must fail as invalid_params
// instead of turning the whole topic unavailable on every refresh.
func ValidateConversationCursor(raw, sort string) error {
	if sort == "" {
		sort = "last_activity"
	}
	switch sort {
	case "last_activity", "created_at", "tokens", "cost":
	default:
		return &FieldError{Path: "sort", Reason: "must be last_activity, cost, tokens or created_at"}
	}
	cursor, err := decodeConversationCursor(raw)
	if err != nil {
		return err
	}
	if cursor == nil {
		return nil
	}
	if cursor.Sort != sort {
		return &FieldError{Path: "cursor", Reason: "must be a cursor returned by this endpoint"}
	}
	switch sort {
	case "last_activity", "created_at":
		if _, err := time.Parse(time.RFC3339Nano, cursor.Value); err != nil {
			return invalidConversationCursor()
		}
	case "tokens":
		if _, err := strconv.ParseInt(cursor.Value, 10, 64); err != nil {
			return invalidConversationCursor()
		}
	case "cost":
		value, err := strconv.ParseFloat(cursor.Value, 64)
		if err != nil || math.IsNaN(value) || math.IsInf(value, 0) {
			return invalidConversationCursor()
		}
	}
	return nil
}

func escapeLike(s string) string {
	r := strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)
	return r.Replace(s)
}
