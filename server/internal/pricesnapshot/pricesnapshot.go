// Package pricesnapshot fetches the fixed remote price source, normalizes it,
// and keeps the bounded snapshot versions used for manual model-price approval.
package pricesnapshot

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"sort"
	"sync"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/businesstime"
	"github.com/IvanLi-CN/token-ne/server/internal/features"
	"github.com/IvanLi-CN/token-ne/server/internal/schedule"
	"github.com/IvanLi-CN/token-ne/server/internal/store"
)

const (
	// TaskKind is the scheduled task kind registered for this feature.
	TaskKind = "prices.snapshot.refresh"
	// FetchURL is the fixed allowlisted remote source.
	FetchURL = "https://models.dev/api.json"
	// FetchTimeout bounds one remote request.
	FetchTimeout = 20 * time.Second
	// MaxBodyBytes bounds one remote response.
	MaxBodyBytes = 16 << 20
	// TaskLease bounds one scheduled run before another process may retry.
	TaskLease = 10 * time.Minute
)

var firstPartyProviders = map[string]bool{
	"openai": true, "anthropic": true, "google": true, "meta": true,
	"meta-llama": true, "mistral": true, "deepseek": true, "xai": true,
	"alibaba": true, "moonshotai": true, "zhipuai": true, "cohere": true,
	"nvidia": true,
}

// Store is the persistence surface the snapshot refresher needs.
type Store interface {
	SavePriceSnapshot(context.Context, string, string, time.Time, []store.PriceSnapshotRow, store.Audit) (store.PriceSnapshot, bool, error)
	PriceSnapshotState(context.Context, string) (store.PriceSnapshotState, error)
	ScheduledTask(context.Context, string) (store.ScheduledTask, error)
	SetPriceSnapshotTaskEnabled(context.Context, bool, string, store.Audit) error
	ClaimDueScheduledTask(context.Context, string, time.Duration) (store.ScheduledTask, bool, error)
	StartScheduledTaskRun(context.Context, string, string) (store.ScheduledTaskRun, error)
	FinishScheduledTaskRun(context.Context, string, string, any, *string) error
	FinishScheduledTask(context.Context, string, bool, *string, *time.Time, *time.Time, bool, store.Audit) error
	FeatureStates(context.Context) (map[string]store.FeatureState, error)
	BusinessTimezone(context.Context) (string, bool, error)
}

// Service owns remote fetching and snapshot scheduling.
type Service struct {
	Store       Store
	URL         string
	Client      *http.Client
	Timezone    string
	TimezoneSet bool
	mu          sync.Mutex
}

// FetchResult is one refresh attempt and its observable state.
type FetchResult struct {
	Snapshot store.PriceSnapshot
	Changed  bool
	State    store.PriceSnapshotState
}

type modelsDevModel struct {
	Name        string `json:"name"`
	ReleaseDate string `json:"release_date"`
	Cost        struct {
		Input      *float64 `json:"input"`
		Output     *float64 `json:"output"`
		CacheRead  *float64 `json:"cache_read"`
		CacheWrite *float64 `json:"cache_write"`
	} `json:"cost"`
}

type modelsDevProvider struct {
	Models map[string]modelsDevModel `json:"models"`
}

// Refresh performs one manual or scheduled fetch. A manual refresh records a
// task run but leaves the scheduled task's next run untouched.
func (s *Service) Refresh(ctx context.Context, trigger string) (FetchResult, error) {
	return s.refresh(ctx, trigger, nil)
}

func (s *Service) refresh(ctx context.Context, trigger string, claimed *store.ScheduledTask) (FetchResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	run, err := s.Store.StartScheduledTaskRun(ctx, store.PriceSnapshotTaskKey, trigger)
	if err != nil {
		return FetchResult{}, err
	}
	rows, hash, fetchedAt, err := s.fetch(ctx)
	if err != nil {
		message := err.Error()
		_ = s.Store.FinishScheduledTaskRun(ctx, run.ID, "failed", map[string]any{}, &message)
		if claimed != nil {
			s.finishTask(ctx, claimed, false, &message)
		}
		return FetchResult{}, err
	}
	payload, _ := json.Marshal(map[string]string{"trigger": trigger})
	audit := store.Audit{
		Actor: "scheduler", Action: "price.snapshot.store", TargetType: "price_snapshot",
		Payload: payload,
	}
	if trigger == "manual" {
		audit.Actor = "admin"
	}
	snapshot, changed, err := s.Store.SavePriceSnapshot(ctx, store.PriceSnapshotSourceID, hash, fetchedAt, rows, audit)
	if err != nil {
		message := err.Error()
		_ = s.Store.FinishScheduledTaskRun(ctx, run.ID, "failed", map[string]any{}, &message)
		if claimed != nil {
			s.finishTask(ctx, claimed, false, &message)
		}
		return FetchResult{}, err
	}
	state, err := s.Store.PriceSnapshotState(ctx, store.PriceSnapshotSourceID)
	if err != nil {
		state = store.PriceSnapshotState{Snapshot: &snapshot}
	}
	_ = s.Store.FinishScheduledTaskRun(ctx, run.ID, "succeeded", map[string]any{
		"changed": changed, "retained": state.Retained, "candidates": state.CandidateCount,
	}, nil)
	if claimed != nil {
		s.finishTask(ctx, claimed, true, nil)
	}
	return FetchResult{Snapshot: snapshot, Changed: changed, State: state}, nil
}

func (s *Service) finishTask(ctx context.Context, task *store.ScheduledTask, success bool, lastError *string) {
	next := time.Now().Add(10 * time.Minute)
	if success {
		if value := s.nextRun(ctx, task); value != nil {
			next = *value
		}
	}
	taskKey := store.PriceSnapshotTaskKey
	audit := store.Audit{Actor: "scheduler", Action: "scheduled_task.run", TargetType: "scheduled_task", TargetID: &taskKey}
	_ = s.Store.FinishScheduledTask(ctx, task.Key, success, lastError, &next, task.LastStartedAt, false, audit)
}

func (s *Service) nextRun(ctx context.Context, task *store.ScheduledTask) *time.Time {
	loc := time.UTC
	if projection, err := businesstime.Resolve(ctx, s.Store, s.Timezone, s.TimezoneSet); err == nil {
		loc = projection.Location
	}
	parsed, err := schedule.Parse(task.CronExpression)
	if err != nil {
		return nil
	}
	value := parsed.Next(time.Now(), loc)
	if value.IsZero() {
		return nil
	}
	return &value
}

// RunScheduler reconciles the feature gate with the task row and runs due
// snapshots. It never applies prices.
func (s *Service) RunScheduler(ctx context.Context, tick time.Duration) {
	if tick <= 0 {
		tick = 30 * time.Second
	}
	timer := time.NewTicker(tick)
	defer timer.Stop()
	s.reconcile(ctx)
	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
			s.reconcile(ctx)
			s.runDue(ctx)
		}
	}
}

func (s *Service) reconcile(ctx context.Context) {
	active, err := s.active(ctx)
	if err != nil {
		return
	}
	task, err := s.Store.ScheduledTask(ctx, store.PriceSnapshotTaskKey)
	if err != nil || task.Enabled == active {
		return
	}
	taskKey := store.PriceSnapshotTaskKey
	audit := store.Audit{Actor: "scheduler", Action: "scheduled_task.enable", TargetType: "scheduled_task", TargetID: &taskKey}
	_ = s.Store.SetPriceSnapshotTaskEnabled(ctx, active, s.Timezone, audit)
}

func (s *Service) runDue(ctx context.Context) {
	active, err := s.active(ctx)
	if err != nil || !active {
		return
	}
	task, ok, err := s.Store.ClaimDueScheduledTask(ctx, TaskKind, TaskLease)
	if err != nil || !ok {
		return
	}
	_, _ = s.refresh(ctx, "scheduled", &task)
}

func (s *Service) active(ctx context.Context) (bool, error) {
	states, err := s.Store.FeatureStates(ctx)
	if err != nil {
		return false, err
	}
	enabled := func(key string) bool {
		definition, ok := features.Lookup(key)
		if !ok || definition.Control.Type != features.Toggle {
			return false
		}
		raw := stateRaw(states, key)
		value, err := features.DecodeBool(definition, raw)
		return err == nil && value
	}
	return enabled(features.PriceSync) && enabled(features.PriceAutoRefresh), nil
}

func stateRaw(states map[string]store.FeatureState, key string) json.RawMessage {
	if state, ok := states[key]; ok {
		return state.Value
	}
	definition, ok := features.Lookup(key)
	if !ok {
		return nil
	}
	raw, _ := features.DefaultRaw(definition)
	return raw
}

func (s *Service) fetch(ctx context.Context) ([]store.PriceSnapshotRow, string, time.Time, error) {
	endpoint := s.URL
	if endpoint == "" {
		endpoint = FetchURL
	}
	ctx, cancel := context.WithTimeout(ctx, FetchTimeout)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, "", time.Time{}, err
	}
	request.Header.Set("Accept", "application/json")
	client := s.Client
	if client == nil {
		client = &http.Client{
			Timeout: FetchTimeout,
			CheckRedirect: func(req *http.Request, via []*http.Request) error {
				if len(via) >= 3 {
					return errors.New("remote price source redirect limit exceeded")
				}
				if req.URL.Scheme != "https" {
					return errors.New("remote price source redirect must use https")
				}
				return nil
			},
		}
	}
	response, err := client.Do(request)
	if err != nil {
		return nil, "", time.Time{}, fmt.Errorf("remote price source unavailable: %w", err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return nil, "", time.Time{}, fmt.Errorf("remote price source returned %s", response.Status)
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, MaxBodyBytes+1))
	if err != nil {
		return nil, "", time.Time{}, err
	}
	if len(body) > MaxBodyBytes {
		return nil, "", time.Time{}, errors.New("remote price source response is too large")
	}
	rows, err := parse(body)
	if err != nil {
		return nil, "", time.Time{}, err
	}
	hash, err := Hash(rows)
	if err != nil {
		return nil, "", time.Time{}, err
	}
	return rows, hash, time.Now().UTC(), nil
}

func parse(body []byte) ([]store.PriceSnapshotRow, error) {
	var providers map[string]modelsDevProvider
	if err := json.Unmarshal(body, &providers); err != nil {
		return nil, fmt.Errorf("remote price source payload is invalid: %w", err)
	}
	rows := []store.PriceSnapshotRow{}
	for providerID, provider := range providers {
		if !firstPartyProviders[providerID] {
			continue
		}
		for modelID, model := range provider.Models {
			row := store.PriceSnapshotRow{
				SourceModelID: providerID + "/" + modelID,
				Vendor:        providerID,
				Input:         model.Cost.Input,
				Cached:        model.Cost.CacheRead,
				CacheWrite:    model.Cost.CacheWrite,
				Output:        model.Cost.Output,
			}
			if model.ReleaseDate != "" {
				if value, err := time.Parse("2006-01-02", model.ReleaseDate); err == nil {
					row.ReleasedAt = &value
				}
			}
			rows = append(rows, row)
		}
	}
	if len(rows) == 0 {
		return nil, errors.New("remote price source contains no usable first-party rows")
	}
	sort.Slice(rows, func(i, j int) bool { return rows[i].SourceModelID < rows[j].SourceModelID })
	return rows, nil
}

// Hash returns the canonical content hash used for snapshot comparison.
func Hash(rows []store.PriceSnapshotRow) (string, error) {
	raw, err := json.Marshal(rows)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:]), nil
}
