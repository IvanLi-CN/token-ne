package live

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"sort"
	"strings"
	"time"
	"unicode"

	"github.com/IvanLi-CN/token-ne/server/internal/store"
	"github.com/google/uuid"
)

// topicNames is the closed topic registry. Anything else is answered with an
// unavailable frame instead of closing the connection.
var topicNames = map[string]bool{
	"live.summary":         true,
	"live.active":          true,
	"live.records":         true,
	"live.conversations":   true,
	"live.models":          true,
	"live.errors":          true,
	"live.routing":         true,
	"live.egress":          true,
	"live.system":          true,
	"live.upstreams":       true,
	"live.timeseries":      true,
	"live.heatmap":         true,
	"live.upstream-detail": true,
	"live.sessions":        true,
}

type SummaryParams struct {
	Window string `json:"window,omitempty"`
	// Range is the legacy pre-window selector (today/yesterday/24h). It is
	// accepted on the wire for pages opened before an upgrade and normalized to
	// Window before the canonical subscription key is built.
	Range string `json:"range,omitempty"`
}

// stringList accepts both the legacy scalar form and a JSON array so an old
// page's open subscription keeps working after a control-plane upgrade.
type stringList []string

func (l *stringList) UnmarshalJSON(data []byte) error {
	if string(data) == "null" {
		*l = nil
		return nil
	}
	var single string
	if err := json.Unmarshal(data, &single); err == nil {
		*l = stringList{single}
		return nil
	}
	var many []string
	if err := json.Unmarshal(data, &many); err != nil {
		return err
	}
	*l = stringList(many)
	return nil
}

func (l stringList) MarshalJSON() ([]byte, error) {
	return json.Marshal([]string(l))
}

// intList accepts a scalar or an array for the same compatibility reason.
type intList []int

func (l *intList) UnmarshalJSON(data []byte) error {
	trimmed := bytes.TrimSpace(data)
	if bytes.Equal(trimmed, []byte("null")) {
		*l = nil
		return nil
	}
	if len(trimmed) > 0 && trimmed[0] == '[' {
		var items []json.RawMessage
		if err := json.Unmarshal(trimmed, &items); err != nil {
			return err
		}
		out := make(intList, 0, len(items))
		for _, item := range items {
			value, ok, err := parseIntListElement(item)
			if err != nil {
				return err
			}
			if ok {
				out = append(out, value)
			}
		}
		if len(out) == 0 {
			*l = nil
		} else {
			*l = out
		}
		return nil
	}
	value, ok, err := parseIntListElement(trimmed)
	if err != nil {
		return err
	}
	if !ok {
		*l = nil
		return nil
	}
	*l = intList{value}
	return nil
}

func parseIntListElement(raw json.RawMessage) (int, bool, error) {
	item := bytes.TrimSpace(raw)
	if len(item) == 0 || bytes.Equal(item, []byte("null")) {
		return 0, false, nil
	}
	if item[0] == '"' {
		var text string
		if err := json.Unmarshal(item, &text); err != nil {
			return 0, false, err
		}
		if text == "" {
			return 0, false, nil
		}
		return 0, false, errors.New("http_status must be an integer or integer array")
	}
	var value int
	if err := json.Unmarshal(item, &value); err != nil {
		return 0, false, err
	}
	return value, true, nil
}

func (l intList) MarshalJSON() ([]byte, error) {
	return json.Marshal([]int(l))
}

type RecordFilters struct {
	Model         stringList `json:"model"`
	ResolvedModel *string    `json:"resolved_model"`
	Upstream      stringList `json:"upstream"`
	Status        stringList `json:"status"`
	HTTPStatus    intList    `json:"http_status"`
	DownstreamKey stringList `json:"downstream_key"`
	Source        *string    `json:"source"`
}

type RecordsParams struct {
	Limit   int           `json:"limit"`
	Filters RecordFilters `json:"filters"`
}

type ConversationsParams struct {
	Limit  int    `json:"limit"`
	Sort   string `json:"sort"`
	Window string `json:"window"`
}

// SessionsParams is the persistent conversation list subscription. It mirrors
// the GET /api/conversations filter surface; affinity comes from the same
// working-set snapshot as live.conversations when available.
type SessionsParams struct {
	Limit  int        `json:"limit"`
	Sort   string     `json:"sort"`
	Status stringList `json:"status"`
	Source *string    `json:"source"`
	Model  *string    `json:"model"`
	Query  *string    `json:"q"`
	From   *time.Time `json:"from,omitempty"`
	To     *time.Time `json:"to,omitempty"`
	Cursor *string    `json:"cursor,omitempty"`
}

type ErrorsParams struct {
	Scope string `json:"scope"`
}

type RoutingParams struct {
	Window string `json:"window"`
	Limit  int    `json:"limit"`
}

type TimeseriesParams struct {
	Metric   string     `json:"metric"`
	Interval string     `json:"interval"`
	From     *time.Time `json:"from,omitempty"`
	To       *time.Time `json:"to,omitempty"`
	Window   string     `json:"window,omitempty"`
	Heatmap  bool       `json:"-"`
}

// heatmapParams is deliberately separate from TimeseriesParams: a heatmap
// subscription must reject the window key even when its value is empty.
type heatmapParams struct {
	Metric   string     `json:"metric"`
	Interval string     `json:"interval"`
	From     *time.Time `json:"from,omitempty"`
	To       *time.Time `json:"to,omitempty"`
}

// UpstreamDetailParams addresses one section page of an upstream detail page.
// Cursor is the already decoded last key of the previous page, so an empty or
// absent value asks for the first page.
type UpstreamDetailParams struct {
	UpstreamID string  `json:"upstream_id"`
	Section    string  `json:"section"`
	Limit      int     `json:"limit"`
	Cursor     *string `json:"cursor,omitempty"`
	Window     string  `json:"window"`
}

type UpstreamsParams struct {
	Window string `json:"window"`
}
type emptyParams struct{}

func parseSpec(name string, raw json.RawMessage) spec {
	s := spec{Subscription: Subscription{Name: name, Params: raw}}
	if !topicNames[name] {
		s.unknown = true
		s.canonical = []byte("{}")
		return s
	}
	if len(raw) == 0 || bytes.Equal(bytes.TrimSpace(raw), []byte("null")) {
		raw = json.RawMessage("{}")
	}
	value, canonical, uerr := parseParams(name, raw)
	s.value, s.canonical, s.paramErr = value, canonical, uerr
	if s.paramErr != nil {
		compact := bytes.Buffer{}
		if json.Compact(&compact, raw) == nil {
			s.canonical = compact.Bytes()
		} else {
			s.canonical = append([]byte(nil), raw...)
		}
	}
	return s
}

func parseParams(name string, raw json.RawMessage) (any, []byte, *Unavailable) {
	var value any
	var uerr *Unavailable
	switch name {
	case "live.summary":
		value, uerr = parseSummaryParams(raw)
	case "live.records":
		value, uerr = parseRecordsParams(raw)
	case "live.conversations":
		value, uerr = parseConversationsParams(raw)
	case "live.sessions":
		p, err := parseSessionsParams(raw)
		if err != nil {
			return nil, nil, err
		}
		value = p
	case "live.errors":
		value, uerr = parseErrorsParams(raw)
	case "live.routing":
		value, uerr = parseRoutingParams(raw)
	case "live.timeseries":
		value, uerr = parseTimeseriesParams(raw)
	case "live.heatmap":
		value, uerr = parseHeatmapParams(raw)
	case "live.upstream-detail":
		value, uerr = parseUpstreamDetailParams(raw)
	case "live.upstreams":
		value, uerr = parseUpstreamsParams(raw)
	default:
		p := emptyParams{}
		if err := decodeParams(raw, &p); err != nil {
			return nil, nil, unavailable("invalid_params", "topic does not accept params")
		}
		value = p
	}
	if uerr != nil {
		return nil, nil, uerr
	}
	canonical, err := json.Marshal(value)
	if err != nil {
		return nil, nil, unavailable("invalid_params", "params are not serializable")
	}
	return value, canonical, nil
}

func invalidParams(message string) *Unavailable {
	return unavailable("invalid_params", message)
}

func parseSummaryParams(raw json.RawMessage) (any, *Unavailable) {
	p := SummaryParams{}
	if err := decodeParams(raw, &p); err != nil {
		return nil, invalidParams("invalid live.summary params")
	}
	if p.Window != "" && p.Range != "" {
		return nil, invalidParams("window and range are mutually exclusive")
	}
	if p.Range != "" {
		switch p.Range {
		case "today", "24h":
			p.Window = window24h
		case "yesterday":
			p.Window = window48h
		default:
			return nil, invalidParams("range must be today, yesterday or 24h")
		}
		p.Range = ""
	}
	if p.Window == "" {
		p.Window = window24h
	}
	if !validWindow(p.Window) {
		return nil, invalidParams("window must be 5m, 1h, 24h, 48h, 1w or all")
	}
	return p, nil
}

func parseConversationsParams(raw json.RawMessage) (any, *Unavailable) {
	p := ConversationsParams{Limit: 20, Sort: "last_invocation", Window: window24h}
	if err := decodeParams(raw, &p); err != nil {
		return nil, invalidParams("invalid live.conversations params")
	}
	if p.Limit < 1 || p.Limit > 100 {
		return nil, invalidParams("limit must be between 1 and 100")
	}
	switch p.Sort {
	case "last_invocation", "cost", "tokens", "created_at":
	default:
		return nil, invalidParams("sort must be last_invocation, cost, tokens or created_at")
	}
	if !validWindow(p.Window) {
		return nil, invalidParams("window must be 5m, 1h, 24h, 48h, 1w or all")
	}
	return p, nil
}

func parseErrorsParams(raw json.RawMessage) (any, *Unavailable) {
	p := ErrorsParams{Scope: "all"}
	if err := decodeParams(raw, &p); err != nil {
		return nil, invalidParams("invalid live.errors params")
	}
	switch p.Scope {
	case "service", "client", "abort", "all":
	default:
		return nil, invalidParams("scope must be service, client, abort or all")
	}
	return p, nil
}

func parseRoutingParams(raw json.RawMessage) (any, *Unavailable) {
	p := RoutingParams{Window: window24h, Limit: 100}
	if err := decodeParams(raw, &p); err != nil {
		return nil, invalidParams("invalid live.routing params")
	}
	switch p.Window {
	case "15m":
		p.Window = window5m
	case "6h":
		p.Window = window24h
	}
	if !validWindow(p.Window) {
		return nil, invalidParams("window must be 5m, 1h, 24h, 48h, 1w or all")
	}
	if p.Limit < 1 || p.Limit > 100 {
		return nil, invalidParams("limit must be between 1 and 100")
	}
	return p, nil
}

func parseTimeseriesParams(raw json.RawMessage) (any, *Unavailable) {
	p := TimeseriesParams{Metric: "requests", Interval: "5m"}
	if err := decodeParams(raw, &p); err != nil {
		return nil, invalidParams("invalid live.timeseries params")
	}
	switch p.Metric {
	case "requests", "tokens", "cost", "network":
	default:
		return nil, invalidParams("metric must be requests, tokens, cost or network")
	}
	if p.Window != "" {
		if !validWindow(p.Window) {
			return nil, invalidParams("window must be 5m, 1h, 24h, 48h, 1w or all")
		}
		if p.From != nil || p.To != nil {
			return nil, invalidParams("window and from/to are mutually exclusive")
		}
		p.Interval = ""
		return p, nil
	}
	switch p.Interval {
	case "5m", "1h", "1d":
	default:
		return nil, invalidParams("interval must be 5m, 1h or 1d")
	}
	if p.From != nil && p.To != nil && !p.From.Before(*p.To) {
		return nil, invalidParams("from must precede to")
	}
	if p.From != nil && p.To != nil && p.To.Sub(*p.From) > 31*24*time.Hour {
		return nil, invalidParams("timeseries window must not exceed 31 days")
	}
	return p, nil
}

func parseHeatmapParams(raw json.RawMessage) (any, *Unavailable) {
	p := heatmapParams{Metric: "requests", Interval: "5m"}
	if err := decodeParams(raw, &p); err != nil {
		return nil, invalidParams("invalid live.heatmap params")
	}
	switch p.Metric {
	case "requests", "tokens", "cost", "network":
	default:
		return nil, invalidParams("metric must be requests, tokens, cost or network")
	}
	switch p.Interval {
	case "5m", "1h":
	default:
		return nil, invalidParams("interval must be 5m or 1h")
	}
	if p.From == nil {
		return nil, invalidParams("from is required")
	}
	if p.To != nil && !p.From.Before(*p.To) {
		return nil, invalidParams("from and to must form a positive range")
	}
	if p.To != nil && p.To.Sub(*p.From) > 31*24*time.Hour {
		return nil, invalidParams("heatmap window must not exceed 31 days")
	}
	return TimeseriesParams{Metric: p.Metric, Interval: p.Interval, From: p.From, To: p.To, Heatmap: true}, nil
}

func parseUpstreamDetailParams(raw json.RawMessage) (any, *Unavailable) {
	p := UpstreamDetailParams{Limit: 50, Window: window24h}
	if err := decodeParams(raw, &p); err != nil {
		return nil, invalidParams("invalid live.upstream-detail params")
	}
	if !validUUID(p.UpstreamID) {
		return nil, invalidParams("upstream_id must be a canonical UUID")
	}
	switch p.Section {
	case "conversations", "models":
	default:
		return nil, invalidParams("section must be conversations or models")
	}
	if p.Limit != 20 && p.Limit != 50 && p.Limit != 100 {
		return nil, invalidParams("limit must be 20, 50 or 100")
	}
	if !validWindow(p.Window) {
		return nil, invalidParams("window must be 5m, 1h, 24h, 48h, 1w or all")
	}
	if p.Cursor != nil && *p.Cursor == "" {
		p.Cursor = nil
	} else if p.Cursor != nil {
		key, uerr := decodeUpstreamDetailCursor(p.Section, *p.Cursor)
		if uerr != nil {
			return nil, uerr
		}
		p.Cursor = &key
	}
	return p, nil
}

func parseUpstreamsParams(raw json.RawMessage) (any, *Unavailable) {
	p := UpstreamsParams{Window: window24h}
	if err := decodeParams(raw, &p); err != nil {
		return nil, invalidParams("invalid live.upstreams params")
	}
	if !validWindow(p.Window) {
		return nil, invalidParams("window must be 5m, 1h, 24h, 48h, 1w or all")
	}
	return p, nil
}

func parseSessionsParams(raw json.RawMessage) (SessionsParams, *Unavailable) {
	p := SessionsParams{Limit: 20, Sort: "last_activity"}
	if err := decodeParams(raw, &p); err != nil {
		return SessionsParams{}, unavailable("invalid_params", "invalid live.sessions params")
	}
	switch p.Limit {
	case 20, 50, 100:
	default:
		return SessionsParams{}, unavailable("invalid_params", "limit must be 20, 50 or 100")
	}
	switch p.Sort {
	case "last_activity", "cost", "tokens", "created_at":
	default:
		return SessionsParams{}, unavailable("invalid_params", "sort must be last_activity, cost, tokens or created_at")
	}
	if len(p.Status) == 0 {
		p.Status = nil
	} else {
		seen := make(map[string]bool, len(p.Status))
		normalized := make(stringList, 0, len(p.Status))
		for _, status := range p.Status {
			status = strings.TrimSpace(status)
			if status == "" {
				continue
			}
			switch status {
			case "active", "idle", "ended", "unknown":
			default:
				return SessionsParams{}, unavailable("invalid_params", "status must be active, idle, ended or unknown")
			}
			if !seen[status] {
				seen[status] = true
				normalized = append(normalized, status)
			}
		}
		if len(normalized) == 0 {
			p.Status = nil
		} else {
			sort.Strings(normalized)
			p.Status = normalized
		}
	}
	if p.Source != nil {
		trimmed := strings.TrimSpace(*p.Source)
		if trimmed == "" {
			p.Source = nil
		} else if trimmed != "gateway" && trimmed != "omp" {
			return SessionsParams{}, unavailable("invalid_params", "source must be gateway or omp")
		} else {
			p.Source = &trimmed
		}
	}
	if p.Model != nil {
		trimmed := strings.TrimSpace(*p.Model)
		if strings.ContainsFunc(trimmed, unicode.IsControl) {
			return SessionsParams{}, unavailable("invalid_params", "model must not contain control characters")
		}
		if trimmed == "" {
			p.Model = nil
		} else {
			p.Model = &trimmed
		}
	}
	if p.Query != nil {
		trimmed := strings.TrimSpace(*p.Query)
		if strings.ContainsFunc(trimmed, unicode.IsControl) {
			return SessionsParams{}, unavailable("invalid_params", "q must not contain control characters")
		}
		if trimmed == "" {
			p.Query = nil
		} else {
			p.Query = &trimmed
		}
	}
	if p.Cursor != nil {
		trimmed := strings.TrimSpace(*p.Cursor)
		if trimmed == "" {
			p.Cursor = nil
		} else if err := store.ValidateConversationCursor(trimmed, p.Sort); err != nil {
			return SessionsParams{}, unavailable("invalid_params", "cursor must be a cursor returned by this endpoint")
		} else {
			p.Cursor = &trimmed
		}
	}
	return p, nil
}

func parseRecordsParams(raw json.RawMessage) (RecordsParams, *Unavailable) {
	p := RecordsParams{Limit: 50}
	if err := decodeParams(raw, &p); err != nil {
		return RecordsParams{}, unavailable("invalid_params", "invalid live.records params")
	}
	if p.Limit != 20 && p.Limit != 50 && p.Limit != 100 {
		return RecordsParams{}, unavailable("invalid_params", "limit must be 20, 50 or 100")
	}
	// Empty form fields mean "no filter"; they must not fail the topic.
	p.Filters.Model = omitEmptyList(p.Filters.Model)
	p.Filters.ResolvedModel = omitEmpty(p.Filters.ResolvedModel)
	p.Filters.Upstream = omitEmptyList(p.Filters.Upstream)
	p.Filters.Status = omitEmptyList(p.Filters.Status)
	p.Filters.HTTPStatus = omitEmptyInts(p.Filters.HTTPStatus)
	p.Filters.DownstreamKey = omitEmptyList(p.Filters.DownstreamKey)
	p.Filters.Source = omitEmpty(p.Filters.Source)
	if uerr := validateRecordFilters(p.Filters); uerr != nil {
		return RecordsParams{}, uerr
	}
	return p, nil
}

func validateRecordFilters(f RecordFilters) *Unavailable {
	for _, outcome := range f.Status {
		switch outcome {
		case "success", "upstream_error", "local_error", "client_disconnected", "aborted":
		default:
			return unavailable("invalid_params", "filters.status must be terminal outcomes")
		}
	}
	for _, name := range f.Model {
		if !validFilterName(name) {
			return unavailable("invalid_params", "filters.model must contain 1 to 256 characters")
		}
	}
	if f.ResolvedModel != nil && !validFilterName(*f.ResolvedModel) {
		return unavailable("invalid_params", "filters.resolved_model must contain 1 to 256 characters")
	}
	for _, id := range f.Upstream {
		if !validUUID(id) {
			return unavailable("invalid_params", "filters.upstream must be canonical UUIDs")
		}
	}
	for _, id := range f.DownstreamKey {
		if !validUUID(id) {
			return unavailable("invalid_params", "filters.downstream_key must be canonical UUIDs")
		}
	}
	for _, code := range f.HTTPStatus {
		if code < 100 || code > 599 {
			return unavailable("invalid_params", "filters.http_status must be between 100 and 599")
		}
	}
	if f.Source != nil && !validSource(*f.Source) {
		return unavailable("invalid_params", "filters.source must match ^[a-z0-9._-]{1,64}$")
	}
	return nil
}

// omitEmpty turns a blank form value into "no filter" so an untouched field
// never invalidates the whole topic.
func omitEmpty(v *string) *string {
	if v == nil || *v == "" {
		return nil
	}
	return v
}

func omitEmptyList(values []string) []string {
	out := make([]string, 0, len(values))
	seen := map[string]struct{}{}
	for _, value := range values {
		if value == "" {
			continue
		}
		if _, ok := seen[value]; ok {
			continue
		}
		seen[value] = struct{}{}
		out = append(out, value)
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func omitEmptyInts(values []int) []int {
	if len(values) == 0 {
		return nil
	}
	out := make([]int, 0, len(values))
	seen := map[int]struct{}{}
	for _, value := range values {
		if _, ok := seen[value]; ok {
			continue
		}
		seen[value] = struct{}{}
		out = append(out, value)
	}
	return out
}

func validFilterName(s string) bool {
	if len(s) < 1 || len(s) > 256 {
		return false
	}
	for _, r := range s {
		if r == 0 {
			return false
		}
	}
	return true
}

func validUUID(s string) bool {
	u, err := uuid.Parse(s)
	return err == nil && u.String() == s
}

func validSource(s string) bool {
	if len(s) < 1 || len(s) > 64 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '.' || c == '_' || c == '-' {
			continue
		}
		return false
	}
	return true
}

func decodeParams(raw json.RawMessage, dst any) error {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return err
	}
	var extra json.RawMessage
	if err := dec.Decode(&extra); !errors.Is(err, io.EOF) {
		return errors.New("unexpected trailing params")
	}
	return nil
}

// terminalRefresh is the merge window for topics backed by persisted terminal
// state. The core usage sender wakes at most every two seconds when idle, so a
// shorter window would mostly rebuild the same rows.
const terminalRefresh = 2 * time.Second

func refreshInterval(name string) time.Duration {
	switch name {
	case "live.active":
		return 250 * time.Millisecond
	case "live.timeseries", "live.heatmap":
		return time.Second
	default:
		// Terminal totals are merged on the two-second window: summary,
		// records, conversations, models, errors, routing, egress, upstreams,
		// the upstream detail page and the system strip all read persisted or
		// polled terminal state.
		return terminalRefresh
	}
}

// build renders one topic snapshot. Errors become a topic-local unavailable
// frame; they never close the stream or stop other topics.
func (h *Hub) build(ctx context.Context, s spec, active ActivePayload) (json.RawMessage, *Unavailable) {
	if s.unknown {
		return nil, unavailable("unknown_topic", "unknown live topic")
	}
	if s.paramErr != nil {
		return nil, s.paramErr
	}
	if h.q == nil {
		return nil, unavailable("storage_unavailable", "live queries are unavailable")
	}
	ctx, cancel := context.WithTimeout(ctx, h.opts.BuildLimit)
	defer cancel()
	start := time.Now()
	var (
		v   any
		err error
	)
	switch p := s.value.(type) {
	case SummaryParams:
		v, err = h.buildSummary(ctx, p, active)
	case RecordsParams:
		v, err = h.buildRecords(ctx, p)
	case ConversationsParams:
		v, err = h.buildConversations(ctx, p, active)
	case SessionsParams:
		v, err = h.buildSessions(ctx, p, active)
	case ErrorsParams:
		v, err = h.buildErrors(ctx, p)
	case RoutingParams:
		v, err = h.buildRouting(ctx, p)
	case TimeseriesParams:
		v, err = h.buildTimeseries(ctx, p)
	case UpstreamDetailParams:
		v, err = h.buildUpstreamDetail(ctx, p, active)
	case UpstreamsParams:
		v, err = h.buildUpstreams(ctx, p, active)
	case emptyParams:
		switch s.Name {
		case "live.active":
			v = active
		case "live.models":
			v, err = h.buildModels(ctx)
		case "live.egress":
			v, err = h.buildEgress(ctx)
		case "live.system":
			v, err = h.buildSystem(ctx, active)
		default:
			return nil, unavailable("unknown_topic", "unknown live topic")
		}
	default:
		return nil, unavailable("invalid_params", "unsupported live topic params")
	}
	if err != nil {
		slog.Warn("live topic snapshot failed", "topic", s.Name, "elapsed", time.Since(start).Round(time.Millisecond), "error", err)
		return nil, unavailableJSON(err)
	}
	b, err := json.Marshal(v)
	if err != nil {
		return nil, unavailable("unavailable", "topic snapshot cannot be encoded")
	}
	return b, nil
}
