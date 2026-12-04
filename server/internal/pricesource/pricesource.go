// Package pricesource implements the controlled price-source boundary: fetch,
// validate, normalize, and turn a versioned dataset into reviewable quotes.
// There is deliberately no network path and no administrator-supplied URL.
package pricesource

import (
	"bytes"
	"embed"
	"encoding/json"
	"errors"
	"math"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"
)

const (
	BuiltinID   = "builtin"
	BuiltinName = "内置价目表"

	MatchExplicit      = "explicit"
	MatchUpstreamExact = "upstream_exact"
	MatchModelExact    = "model_exact"
	MatchNormalized    = "normalized"
	MatchNone          = "none"

	StatusSafe        = "safe"
	StatusNeedsReview = "needs_review"
	StatusConflict    = "conflict"
	StatusMissing     = "missing"
	StatusIgnored     = "ignored"
)

// ErrSourceNotFound is returned for a source ID that the controlled adapter
// does not expose.
var ErrSourceNotFound = errors.New("price source not found")

//go:embed datasets/builtin.json
var datasets embed.FS

// Billing is one normalized price set. nil means unknown; 0 means free.
type Billing struct {
	Input         *float64 `json:"input_usd_per_mtok"`
	Cached        *float64 `json:"cached_input_usd_per_mtok"`
	CacheWrite    *float64 `json:"cache_write_usd_per_mtok"`
	AudioIn       *float64 `json:"audio_input_usd_per_mtok"`
	AudioOut      *float64 `json:"audio_output_usd_per_mtok"`
	Reasoning     *float64 `json:"reasoning_usd_per_mtok"`
	Output        *float64 `json:"output_usd_per_mtok"`
	ImageIn       *float64 `json:"image_input_usd_per_mtok"`
	CachedImageIn *float64 `json:"cached_image_input_usd_per_mtok"`
	ImageOut      *float64 `json:"image_output_usd_per_mtok"`
	Tiers         []Tier   `json:"tiers,omitempty"`
}

// Tier is a long-context price set applied once the prompt reaches the
// threshold, as published by providers that charge a higher rate past a size.
type Tier struct {
	ThresholdTokens int64    `json:"threshold_tokens"`
	Input           *float64 `json:"input_usd_per_mtok"`
	Cached          *float64 `json:"cached_input_usd_per_mtok"`
	CacheWrite      *float64 `json:"cache_write_usd_per_mtok"`
	AudioIn         *float64 `json:"audio_input_usd_per_mtok"`
	AudioOut        *float64 `json:"audio_output_usd_per_mtok"`
	Reasoning       *float64 `json:"reasoning_usd_per_mtok"`
	Output          *float64 `json:"output_usd_per_mtok"`
	ImageIn         *float64 `json:"image_input_usd_per_mtok"`
	CachedImageIn   *float64 `json:"cached_image_input_usd_per_mtok"`
	ImageOut        *float64 `json:"image_output_usd_per_mtok"`
}

// Entry is one source-model row in a versioned dataset. Vendor, released and
// deprecation dates describe the source row itself; they never reach a quote
// target and never change routing.
type Entry struct {
	SourceModelID   string     `json:"source_model_id"`
	Vendor          string     `json:"vendor,omitempty"`
	ReleasedAt      *time.Time `json:"released_at,omitempty"`
	DeprecatedAt    *time.Time `json:"deprecated_at,omitempty"`
	Input           *float64   `json:"input_usd_per_mtok"`
	Cached          *float64   `json:"cached_input_usd_per_mtok"`
	CacheWrite      *float64   `json:"cache_write_usd_per_mtok"`
	AudioIn         *float64   `json:"audio_input_usd_per_mtok"`
	AudioOut        *float64   `json:"audio_output_usd_per_mtok"`
	Reasoning       *float64   `json:"reasoning_usd_per_mtok"`
	Output          *float64   `json:"output_usd_per_mtok"`
	ImageIn         *float64   `json:"image_input_usd_per_mtok"`
	CachedImageIn   *float64   `json:"cached_image_input_usd_per_mtok"`
	ImageOut        *float64   `json:"image_output_usd_per_mtok"`
	WebSearch       *float64   `json:"web_search_usd_per_call,omitempty"`
	CacheWrite1h    *float64   `json:"cache_write_1h_usd_per_mtok,omitempty"`
	Tiers           []Tier     `json:"tiers,omitempty"`
	ExplicitModelID *string    `json:"explicit_model_id,omitempty"`
	// PriceNote is a source-provided explanation of how to read this row's
	// prices (for example peak/off-peak billing). It is display-only and never
	// reaches a quote target or billing.
	PriceNote string `json:"price_note,omitempty"`
}

func (e Entry) billing() Billing {
	return Billing{
		Input: e.Input, Cached: e.Cached, CacheWrite: e.CacheWrite,
		AudioIn: e.AudioIn, AudioOut: e.AudioOut, Reasoning: e.Reasoning, Output: e.Output,
		ImageIn: e.ImageIn, CachedImageIn: e.CachedImageIn, ImageOut: e.ImageOut,
		Tiers: e.Tiers,
	}
}

// TargetModelID is the global model this row installs as. An explicit mapping
// wins; otherwise the row keeps its fully qualified source ID so two vendors
// that share a short name never collide.
func (e Entry) TargetModelID() string {
	if e.ExplicitModelID != nil && *e.ExplicitModelID != "" {
		return *e.ExplicitModelID
	}
	return e.SourceModelID
}

// Dataset is a versioned, embedded snapshot. FetchedAt is the snapshot time,
// not the time a quote run executes.
type Dataset struct {
	Version   string    `json:"version"`
	SourceID  string    `json:"source_id"`
	Name      string    `json:"name"`
	FetchedAt time.Time `json:"fetched_at"`
	Note      string    `json:"note"`
	Models    []Entry   `json:"models"`
}

// Info is the public description of a controlled source.
type Info struct {
	ID      string
	Name    string
	Enabled bool
}

// Target is one price profile the source may quote. UpstreamID nil means the
// model's global default; otherwise it is the upstream-scoped override.
// Names are the source-visible aliases for this target, used only for
// deterministic normalized suggestions.
type Target struct {
	ModelID         string
	UpstreamID      *string
	RevisionID      *string
	TimelineVersion *int64
	UpdatedAt       *time.Time
	Locked          bool
	Current         *Billing
	Names           []string
}

// Quote is one generated price suggestion. It carries the target profile
// identity and baseline captured at generation time.
type Quote struct {
	ModelID             string
	UpstreamID          *string
	SourceModelID       *string
	MatchMethod         string
	Status              string
	Locked              bool
	BasePriceRevisionID *string
	BaseTimelineVersion *int64
	BaseUpdatedAt       *time.Time
	Current             *Billing
	Proposed            *Billing
}

// Adapter is the controlled price-source boundary. Implementations must not
// perform runtime network access.
type Adapter interface {
	Sources() []Info
	Fetch(sourceID string) (Dataset, error)
	Validate(Dataset) error
	Normalize(string) string
	Quotes(Dataset, []Target) ([]Quote, error)
}

// Builtin is the only shipped adapter: a versioned JSON dataset embedded in
// the binary.
type Builtin struct{}

func (Builtin) Sources() []Info {
	return []Info{{ID: BuiltinID, Name: BuiltinName, Enabled: true}}
}

func (Builtin) Fetch(sourceID string) (Dataset, error) {
	if sourceID != BuiltinID {
		return Dataset{}, ErrSourceNotFound
	}
	return loadBuiltin()
}

func (Builtin) Validate(d Dataset) error {
	return validateDataset(d)
}

func (Builtin) Normalize(name string) string {
	return Normalize(name)
}

func (Builtin) Quotes(d Dataset, targets []Target) ([]Quote, error) {
	if err := validateDataset(d); err != nil {
		return nil, err
	}
	return generateQuotes(d, targets), nil
}

var (
	builtinOnce sync.Once
	builtinData Dataset
	builtinErr  error
)

func loadBuiltin() (Dataset, error) {
	builtinOnce.Do(func() {
		raw, err := datasets.ReadFile("datasets/builtin.json")
		if err != nil {
			builtinErr = err
			return
		}
		var d Dataset
		decoder := json.NewDecoder(bytes.NewReader(raw))
		decoder.DisallowUnknownFields()
		if err = decoder.Decode(&d); err != nil {
			builtinErr = err
			return
		}
		if err = validateDataset(d); err != nil {
			builtinErr = err
			return
		}
		if d.SourceID != BuiltinID {
			builtinErr = errors.New("builtin dataset source_id mismatch")
			return
		}
		builtinData = d
	})
	return builtinData, builtinErr
}

// Normalize applies exactly the REQ-MUM-008 steps: lowercase, trim, drop one
// leading vendor/ segment, map _ and . to -, and collapse repeated -. No edit
// distance, token similarity, or stop-word removal is performed.
func Normalize(name string) string {
	s := strings.ToLower(strings.TrimSpace(name))
	if i := strings.IndexByte(s, '/'); i > 0 {
		s = s[i+1:]
	}
	var b strings.Builder
	b.Grow(len(s))
	dash := false
	for _, r := range s {
		if r == '_' || r == '.' {
			r = '-'
		}
		if r == '-' {
			if dash {
				continue
			}
			dash = true
		} else {
			dash = false
		}
		b.WriteRune(r)
	}
	return b.String()
}

func validateDataset(d Dataset) error {
	if !validText(d.SourceID, 128) || d.SourceID != strings.TrimSpace(d.SourceID) {
		return errors.New("price source id must be 1 to 128 non-space characters")
	}
	if !validText(d.Name, 128) {
		return errors.New("price source name must be 1 to 128 characters")
	}
	if !validText(d.Version, 64) {
		return errors.New("price source dataset version is required")
	}
	if d.FetchedAt.IsZero() {
		return errors.New("price source fetched_at is required")
	}
	if !validText(d.Note, 1024) {
		return errors.New("price source note is required")
	}
	seen := map[string]bool{}
	targets := map[string]string{}
	for _, m := range d.Models {
		if !validText(m.SourceModelID, 256) {
			return errors.New("price source model id must be 1 to 256 characters")
		}
		if seen[m.SourceModelID] {
			return errors.New("price source contains a duplicate source_model_id: " + m.SourceModelID)
		}
		seen[m.SourceModelID] = true
		if previous, ok := targets[m.TargetModelID()]; ok {
			return errors.New("price source maps two rows to the same target model: " + m.TargetModelID() + " (" + previous + ", " + m.SourceModelID + ")")
		}
		targets[m.TargetModelID()] = m.SourceModelID
		if m.ExplicitModelID != nil && !validText(*m.ExplicitModelID, 256) {
			return errors.New("price source explicit_model_id must be 1 to 256 characters")
		}
		if m.PriceNote != "" && (strings.TrimSpace(m.PriceNote) == "" || utf8.RuneCountInString(m.PriceNote) > 1024 || strings.ContainsFunc(m.PriceNote, unicode.IsControl)) {
			return errors.New("price source model note must be 1 to 1024 non-control characters")
		}
		if m.Input == nil && m.Cached == nil && m.Output == nil && m.CacheWrite == nil &&
			m.AudioIn == nil && m.AudioOut == nil && m.Reasoning == nil &&
			m.ImageIn == nil && m.CachedImageIn == nil && m.ImageOut == nil {
			return errors.New("price source model has no prices: " + m.SourceModelID)
		}
		for _, p := range []*float64{m.Input, m.Cached, m.CacheWrite, m.AudioIn, m.AudioOut, m.Reasoning, m.Output,
			m.ImageIn, m.CachedImageIn, m.ImageOut, m.WebSearch, m.CacheWrite1h} {
			if p != nil && (*p < 0 || *p >= 1e8 || math.IsNaN(*p) || math.IsInf(*p, 0)) {
				return errors.New("price source prices must be nonnegative numeric(14,6) values")
			}
		}
		for i, tier := range m.Tiers {
			if tier.ThresholdTokens <= 0 {
				return errors.New("price source tier thresholds must be positive")
			}
			if i > 0 && tier.ThresholdTokens <= m.Tiers[i-1].ThresholdTokens {
				return errors.New("price source tiers must be ordered by threshold")
			}
			for _, p := range []*float64{tier.Input, tier.Cached, tier.CacheWrite, tier.AudioIn, tier.AudioOut, tier.Reasoning, tier.Output,
				tier.ImageIn, tier.CachedImageIn, tier.ImageOut} {
				if p != nil && (*p < 0 || *p >= 1e8 || math.IsNaN(*p) || math.IsInf(*p, 0)) {
					return errors.New("price source tier prices must be nonnegative numeric(14,6) values")
				}
			}
		}
	}
	return nil
}

func validText(s string, max int) bool {
	return strings.TrimSpace(s) != "" && utf8.RuneCountInString(s) <= max && !strings.ContainsFunc(s, unicode.IsControl)
}

func generateQuotes(d Dataset, targets []Target) []Quote {
	quotes := make([]Quote, len(targets))
	for ti, t := range targets {
		q := Quote{
			ModelID:             t.ModelID,
			UpstreamID:          t.UpstreamID,
			MatchMethod:         MatchNone,
			Status:              StatusMissing,
			Locked:              t.Locked,
			BasePriceRevisionID: t.RevisionID,
			BaseTimelineVersion: t.TimelineVersion,
			BaseUpdatedAt:       t.UpdatedAt,
			Current:             cloneBilling(t.Current),
		}
		method, chosen := exactMatches(d.Models, t)
		if len(chosen) > 0 {
			sort.Slice(chosen, func(a, b int) bool { return chosen[a].SourceModelID < chosen[b].SourceModelID })
			q.SourceModelID = new(chosen[0].SourceModelID)
			q.MatchMethod = method
			same := samePrices(chosen)
			proposed := mergeBilling(t.Current, chosen[0].billing())
			if same {
				q.Proposed = &proposed
			}
			switch {
			case !same:
				q.Status = StatusConflict
			case sameBilling(t.Current, proposed):
				q.Status = StatusIgnored
			case t.Locked:
				q.Status = StatusConflict
			default:
				q.Status = StatusSafe
			}
			quotes[ti] = q
			continue
		}

		normalized := normalizedMatchesFor(d.Models, t)
		if len(normalized) > 0 {
			sort.Slice(normalized, func(a, b int) bool { return normalized[a].SourceModelID < normalized[b].SourceModelID })
			q.SourceModelID = new(normalized[0].SourceModelID)
			q.MatchMethod = MatchNormalized
			same := samePrices(normalized)
			proposed := mergeBilling(t.Current, normalized[0].billing())
			if same {
				q.Proposed = &proposed
			}
			switch {
			case !same:
				q.Status = StatusConflict
			case sameBilling(t.Current, proposed):
				q.Status = StatusIgnored
			case t.Locked:
				q.Status = StatusConflict
			default:
				q.Status = StatusNeedsReview
			}
		}
		// Unmatched targets keep the initialized missing quote.
		quotes[ti] = q
	}
	return quotes
}

func exactMatches(entries []Entry, t Target) (string, []Entry) {
	bestTier := 99
	var best []Entry
	method := MatchNone
	for _, e := range entries {
		tier := 99
		switch {
		case t.UpstreamID == nil && e.ExplicitModelID != nil && *e.ExplicitModelID == t.ModelID:
			tier = 0
		case t.UpstreamID == nil && e.SourceModelID == t.ModelID:
			tier = 2
		case t.UpstreamID != nil && matchesAny(e.SourceModelID, t.Names):
			tier = 1
		}
		if tier == 99 {
			continue
		}
		if tier < bestTier {
			bestTier, best = tier, []Entry{e}
		} else if tier == bestTier {
			best = append(best, e)
		}
	}
	switch bestTier {
	case 0:
		method = MatchExplicit
	case 1:
		method = MatchUpstreamExact
	case 2:
		method = MatchModelExact
	}
	return method, best
}

func normalizedMatchesFor(entries []Entry, t Target) []Entry {
	out := []Entry{}
	for _, e := range entries {
		if e.ExplicitModelID != nil {
			continue
		}
		norm := Normalize(e.SourceModelID)
		if norm == "" {
			continue
		}
		if normalizedMatches(norm, t) {
			out = append(out, e)
		}
	}
	return out
}

func normalizedMatches(norm string, t Target) bool {
	for _, name := range t.Names {
		if Normalize(name) == norm {
			return true
		}
	}
	return false
}

func matchesAny(value string, names []string) bool {
	for _, name := range names {
		if name == value {
			return true
		}
	}
	return false
}

func samePrices(entries []Entry) bool {
	if len(entries) == 0 {
		return false
	}
	first := entries[0].billing()
	for _, e := range entries[1:] {
		if !sameBilling(&first, e.billing()) {
			return false
		}
	}
	return true
}

func sameBilling(a *Billing, b Billing) bool {
	if a == nil {
		return false
	}
	if !samePrice(a.Input, b.Input) || !samePrice(a.Cached, b.Cached) ||
		!samePrice(a.CacheWrite, b.CacheWrite) || !samePrice(a.AudioIn, b.AudioIn) ||
		!samePrice(a.AudioOut, b.AudioOut) || !samePrice(a.Reasoning, b.Reasoning) ||
		!samePrice(a.Output, b.Output) ||
		!samePrice(a.ImageIn, b.ImageIn) || !samePrice(a.CachedImageIn, b.CachedImageIn) ||
		!samePrice(a.ImageOut, b.ImageOut) || len(a.Tiers) != len(b.Tiers) {
		return false
	}
	for i := range a.Tiers {
		if a.Tiers[i].ThresholdTokens != b.Tiers[i].ThresholdTokens ||
			!samePrice(a.Tiers[i].Input, b.Tiers[i].Input) ||
			!samePrice(a.Tiers[i].Cached, b.Tiers[i].Cached) ||
			!samePrice(a.Tiers[i].CacheWrite, b.Tiers[i].CacheWrite) ||
			!samePrice(a.Tiers[i].AudioIn, b.Tiers[i].AudioIn) ||
			!samePrice(a.Tiers[i].AudioOut, b.Tiers[i].AudioOut) ||
			!samePrice(a.Tiers[i].Reasoning, b.Tiers[i].Reasoning) ||
			!samePrice(a.Tiers[i].Output, b.Tiers[i].Output) ||
			!samePrice(a.Tiers[i].ImageIn, b.Tiers[i].ImageIn) ||
			!samePrice(a.Tiers[i].CachedImageIn, b.Tiers[i].CachedImageIn) ||
			!samePrice(a.Tiers[i].ImageOut, b.Tiers[i].ImageOut) {
			return false
		}
	}
	return true
}

func samePrice(a, b *float64) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	return math.Round(*a*1e6) == math.Round(*b*1e6)
}

// mergeBilling fills dimensions the source leaves unknown with the current
// profile. A quote must never turn a configured rate into "unknown" merely
// because one dataset row omitted that dimension; an explicit source value
// (including zero) still wins, and a non-empty tier ladder replaces the base.
func mergeBilling(current *Billing, proposed Billing) Billing {
	if current == nil {
		return proposed
	}
	pick := func(next, cur *float64) *float64 {
		if next != nil {
			return next
		}
		return cur
	}
	out := Billing{
		Input:         pick(proposed.Input, current.Input),
		Cached:        pick(proposed.Cached, current.Cached),
		CacheWrite:    pick(proposed.CacheWrite, current.CacheWrite),
		AudioIn:       pick(proposed.AudioIn, current.AudioIn),
		AudioOut:      pick(proposed.AudioOut, current.AudioOut),
		Reasoning:     pick(proposed.Reasoning, current.Reasoning),
		Output:        pick(proposed.Output, current.Output),
		ImageIn:       pick(proposed.ImageIn, current.ImageIn),
		CachedImageIn: pick(proposed.CachedImageIn, current.CachedImageIn),
		ImageOut:      pick(proposed.ImageOut, current.ImageOut),
		Tiers:         proposed.Tiers,
	}
	if len(out.Tiers) == 0 && len(current.Tiers) > 0 {
		out.Tiers = current.Tiers
	}
	return out
}

func cloneBilling(b *Billing) *Billing {
	if b == nil {
		return nil
	}
	return new(*b)
}
