package cores

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"sync"
	"sync/atomic"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/store"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

type affinityInvalidator interface {
	AffinityInvalidate(context.Context, string, string, []byte) error
}

// PushAffinityInvalidation is best-effort. The manual mutation is already
// committed and the config epoch is the durable convergence path; this push is
// the fast path that clears caches before the next config pull.
func (r *Runtime) PushAffinityInvalidation(ctx context.Context, keys []store.AffinityKey, clearAll bool) {
	client, ok := r.Peer.(affinityInvalidator)
	if !ok || r.Pool == nil && r.DB == nil {
		return
	}
	readCtx, readCancel := context.WithTimeout(ctx, 2*time.Second)
	defer readCancel()
	var epoch int64
	err := r.database().QueryRow(readCtx, `select coalesce((value #>> '{}')::bigint,0) from system_state where key='affinity_manual_epoch'`).Scan(&epoch)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		slog.Warn("affinity invalidate epoch read failed", "error", err)
	}
	body, err := json.Marshal(map[string]any{
		"manual_epoch": epoch,
		"clear_all":    clearAll,
		"keys":         keys,
	})
	if err != nil {
		return
	}
	rows, err := r.database().Query(readCtx, `select address from core_instances
 where pruned_at is null and state in ('running','draining','stopping') and address <> ''
   and coalesce(control_status->'features','[]'::jsonb) ? 'conversation_affinity'
 order by id`)
	if err != nil {
		slog.Warn("affinity invalidate core list failed", "error", err)
		return
	}
	var addresses []string
	for rows.Next() {
		var address string
		if err := rows.Scan(&address); err != nil {
			slog.Warn("affinity invalidate core address read failed", "error", err)
			rows.Close()
			return
		}
		addresses = append(addresses, address)
	}
	if err := rows.Err(); err != nil {
		slog.Warn("affinity invalidate core list read failed", "error", err)
		rows.Close()
		return
	}
	rows.Close()
	if len(addresses) == 0 {
		return
	}
	readCancel()
	ctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	var wait sync.WaitGroup
	var failed atomic.Bool
	for _, address := range addresses {
		wait.Add(1)
		go func(address string) {
			defer wait.Done()
			requestID, err := uuid.NewV7()
			if err != nil {
				failed.Store(true)
				return
			}
			for attempt := 0; attempt < 3; attempt++ {
				requestCtx, requestCancel := context.WithTimeout(ctx, 2*time.Second)
				err := client.AffinityInvalidate(requestCtx, address, requestID.String(), body)
				requestCancel()
				if err == nil {
					return
				}
				if ctx.Err() != nil {
					failed.Store(true)
					return
				}
				if errors.Is(err, ErrInvalid) {
					failed.Store(true)
					return
				}
				if attempt < 2 {
					time.Sleep(time.Duration(attempt+1) * 100 * time.Millisecond)
				}
			}
			failed.Store(true)
			slog.Warn("affinity invalidate push failed", "address", address)
		}(address)
	}
	wait.Wait()
	if r.Metrics != nil {
		if failed.Load() {
			r.Metrics.ObserveAffinityInvalidate("failed")
		} else {
			r.Metrics.ObserveAffinityInvalidate("ok")
		}
	}
}
