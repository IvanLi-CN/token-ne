package store

import (
	"context"
	"errors"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/auth"
	"github.com/IvanLi-CN/token-ne/server/internal/schedule"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

const proxySubscriptionColumns = "id::text,name,url_ciphertext,url_nonce,url_fingerprint,interval_seconds,enabled,last_refresh_at,last_success_at,last_error,consecutive_failures,created_at,updated_at"

// ProxySubscriptionTaskKey is the single scheduler key for all subscription
// refreshes. Subscriptions are inputs to this task, never task owners.
func ProxySubscriptionTaskKey() string { return "proxy.subscription.refresh" }

func scanProxySubscription(row pgx.Row) (ProxySubscription, error) {
	var p ProxySubscription
	err := row.Scan(&p.ID, &p.Name, &p.URLCiphertext, &p.URLNonce, &p.URLFingerprint,
		&p.IntervalSeconds, &p.Enabled, &p.LastRefreshAt, &p.LastSuccessAt, &p.LastError,
		&p.ConsecutiveFailures, &p.Created, &p.Updated)
	return p, normalize(err)
}

func (s *Store) ProxySubscriptions(ctx context.Context) ([]ProxySubscription, error) {
	rows, err := s.Pool.Query(ctx, "select "+proxySubscriptionColumns+" from proxy_subscriptions order by created_at,id")
	if err != nil {
		return nil, normalize(err)
	}
	defer rows.Close()
	out := []ProxySubscription{}
	for rows.Next() {
		p, err := scanProxySubscription(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, normalize(rows.Err())
}

func (s *Store) ProxySubscription(ctx context.Context, id string) (ProxySubscription, error) {
	return scanProxySubscription(s.Pool.QueryRow(ctx, "select "+proxySubscriptionColumns+" from proxy_subscriptions where id=$1", id))
}

func (s *Store) ProxySubscriptionByFingerprint(ctx context.Context, fingerprint []byte) (ProxySubscription, error) {
	return scanProxySubscription(s.Pool.QueryRow(ctx, "select "+proxySubscriptionColumns+" from proxy_subscriptions where url_fingerprint=$1", fingerprint))
}

// SaveProxySubscription stores the administrator-owned fields. When cron is
// non-empty the global subscription-update task and every subscription's
// compatibility interval are updated in the same transaction, so a partial
// save cannot leave the subscription and its schedule out of sync.
func (s *Store) SaveProxySubscription(ctx context.Context, p ProxySubscription, create bool, cron string, a Audit) (ProxySubscription, error) {
	if create && p.ID == "" {
		p.ID = uuid.NewString()
	}
	err := s.mutate(ctx, a, func(tx pgx.Tx) error {
		var nameTaken bool
		if err := tx.QueryRow(ctx, "select exists(select 1 from proxy_subscriptions where name=$2 and id<>$1)", p.ID, p.Name).Scan(&nameTaken); err != nil {
			return err
		}
		if nameTaken {
			return &FieldError{Path: "name", Reason: "a proxy subscription with this name already exists", Kind: ErrConflict}
		}
		var interval int
		if cron != "" {
			parsed, err := schedule.Parse(cron)
			if err != nil {
				return err
			}
			interval = schedule.IntervalSeconds(cron, time.Now())
			p.IntervalSeconds = interval
			var current string
			if err := tx.QueryRow(ctx, "select cron_expression from scheduled_tasks where key=$1 for update", ProxySubscriptionTaskKey()).Scan(&current); err != nil {
				return err
			}
			if current != cron {
				var next *time.Time
				var enabled bool
				if err := tx.QueryRow(ctx, "select enabled from scheduled_tasks where key=$1", ProxySubscriptionTaskKey()).Scan(&enabled); err != nil {
					return err
				}
				if enabled {
					value := parsed.Next(time.Now())
					if value.IsZero() {
						return schedule.ErrInvalidCron
					}
					next = &value
				}
				if _, err := tx.Exec(ctx, `update scheduled_tasks set cron_expression=$2,interval_seconds=$3,next_run_at=$4,updated_at=now() where key=$1`,
					ProxySubscriptionTaskKey(), cron, interval, next); err != nil {
					return err
				}
			}
		}
		var err error
		if create {
			p, err = scanProxySubscription(tx.QueryRow(ctx, `
insert into proxy_subscriptions(id,name,url_ciphertext,url_nonce,url_fingerprint,interval_seconds,enabled)
values($1,$2,$3,$4,$5,$6,$7) returning `+proxySubscriptionColumns,
				p.ID, p.Name, p.URLCiphertext, p.URLNonce, p.URLFingerprint, p.IntervalSeconds, p.Enabled))
		} else {
			p, err = scanProxySubscription(tx.QueryRow(ctx, `
update proxy_subscriptions set name=$2,url_ciphertext=$3,url_nonce=$4,url_fingerprint=$5,
  interval_seconds=$6,enabled=$7,updated_at=now()
where id=$1 returning `+proxySubscriptionColumns,
				p.ID, p.Name, p.URLCiphertext, p.URLNonce, p.URLFingerprint, p.IntervalSeconds, p.Enabled))
		}
		if err != nil {
			return err
		}
		if cron != "" {
			if _, err := tx.Exec(ctx, `update proxy_subscriptions set interval_seconds=$1,updated_at=now() where interval_seconds<>$1`, interval); err != nil {
				return err
			}
		}
		return nil
	})
	return p, err
}

func (s *Store) DeleteProxySubscription(ctx context.Context, id string, a Audit) error {
	return s.mutate(ctx, a, func(tx pgx.Tx) error {
		// Lock the parent first, matching ApplyProxySubscriptionRefresh. Otherwise a
		// refresh can hold the parent and wait for child rows while the delete holds
		// the child rows and waits for the parent.
		var exists int
		if err := tx.QueryRow(ctx, "select 1 from proxy_subscriptions where id=$1 for update", id).Scan(&exists); err != nil {
			return err
		}
		var bound int
		if err := tx.QueryRow(ctx, `
select count(*) from egress_proxies p
join upstreams u on u.egress_proxy_id=p.id
where p.subscription_id=$1`, id).Scan(&bound); err != nil {
			return err
		}
		if bound > 0 {
			return &FieldError{Path: "subscription_id", Reason: "an imported profile is still bound by an upstream", Kind: ErrConflict}
		}
		if _, err := tx.Exec(ctx, "delete from egress_proxies where subscription_id=$1", id); err != nil {
			if errors.Is(normalize(err), ErrReference) {
				return &FieldError{Path: "subscription_id", Reason: "an imported profile is still bound by an upstream", Kind: ErrConflict}
			}
			return err
		}
		tag, err := tx.Exec(ctx, "delete from proxy_subscriptions where id=$1", id)
		if err == nil && tag.RowsAffected() == 0 {
			return ErrNotFound
		}
		return err
	})
}

// ProxySubscriptionURL decrypts the subscription URL for the refresher and the
// explicit reveal endpoint. List/detail views only receive a domain-masked
// projection from the handler.
func (s *Store) ProxySubscriptionURL(ctx context.Context, id string, master []byte) (string, error) {
	var ciphertext, nonce []byte
	if err := s.Pool.QueryRow(ctx, "select url_ciphertext,url_nonce from proxy_subscriptions where id=$1", id).Scan(&ciphertext, &nonce); err != nil {
		return "", normalize(err)
	}
	plain, err := auth.Decrypt(master, ciphertext, nonce)
	if err != nil {
		return "", err
	}
	return string(plain), nil
}

// RecordProxySubscriptionRefresh records one subscription attempt without
// touching the global scheduled task. Batch refreshes use this and update the
// task once after every subscription finishes.
func (s *Store) RecordProxySubscriptionRefresh(ctx context.Context, id string, success bool, lastError *string, a Audit) error {
	return s.mutate(ctx, a, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `
update proxy_subscriptions set
  last_refresh_at=now(),
  last_success_at=case when $2 then now() else last_success_at end,
  last_error=$3,
  consecutive_failures=case when $2 then 0 else consecutive_failures+1 end,
  updated_at=now()
where id=$1`, id, success, lastError)
		if err == nil && tag.RowsAffected() == 0 {
			return ErrNotFound
		}
		return err
	})
}

// FinishScheduledTask closes one global task attempt. A successful attempt
// clears failures and uses the supplied next cron time; a failure increments
// the task failure counter and keeps the bounded retry time.
func (s *Store) FinishScheduledTask(ctx context.Context, key string, success bool, lastError *string, nextRunAt *time.Time, leaseToken *time.Time, a Audit) error {
	status := "failed"
	if success {
		status = "succeeded"
	}
	return s.mutate(ctx, a, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `
update scheduled_tasks set
  next_run_at=case
    when not enabled then null
    when $6::timestamptz is null or updated_at <= $6::timestamptz then $2::timestamptz
    else next_run_at
  end,
  last_finished_at=now(),
  last_status=$3,
  last_error=$4,
  consecutive_failures=case when $5 then 0 else consecutive_failures+1 end,
  lease_until=null,
  updated_at=now()
where key=$1 and ($6::timestamptz is null or last_started_at=$6)`, key, nextRunAt, status, lastError, success, leaseToken)
		if err == nil && tag.RowsAffected() == 0 {
			return ErrLeaseLost
		}
		return err
	})
}

// ProxySubscriptionNodeCount reports how many profiles currently belong to a
// subscription, including missing tombstones.
func (s *Store) ProxySubscriptionNodeCount(ctx context.Context, id string) (int, error) {
	var count int
	err := s.Pool.QueryRow(ctx, "select count(*) from egress_proxies where subscription_id=$1", id).Scan(&count)
	return count, normalize(err)
}

// ProxySubscriptionNodeCounts batches the list projection so one page does not
// issue one count query per subscription.
func (s *Store) ProxySubscriptionNodeCounts(ctx context.Context, ids []string) (map[string]int, error) {
	out := make(map[string]int, len(ids))
	if len(ids) == 0 {
		return out, nil
	}
	rows, err := s.Pool.Query(ctx, `
select subscription_id::text,count(*) from egress_proxies
where subscription_id::text = any($1::text[])
group by subscription_id`, ids)
	if err != nil {
		return nil, normalize(err)
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		var count int
		if err := rows.Scan(&id, &count); err != nil {
			return nil, err
		}
		out[id] = count
	}
	return out, normalize(rows.Err())
}
