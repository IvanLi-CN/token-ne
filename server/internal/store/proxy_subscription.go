package store

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/auth"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

const proxySubscriptionColumns = "id::text,name,url_ciphertext,url_nonce,url_fingerprint,interval_seconds,enabled,last_refresh_at,last_success_at,last_error,consecutive_failures,created_at,updated_at,retired_at,retired_by,retire_reason"

// ProxySubscriptionTaskKey is the single scheduler key for all subscription
// refreshes. Subscriptions are inputs to this task, never task owners.
func ProxySubscriptionTaskKey() string { return "proxy.subscription.refresh" }

func scanProxySubscription(row pgx.Row) (ProxySubscription, error) {
	var p ProxySubscription
	err := row.Scan(&p.ID, &p.Name, &p.URLCiphertext, &p.URLNonce, &p.URLFingerprint,
		&p.IntervalSeconds, &p.Enabled, &p.LastRefreshAt, &p.LastSuccessAt, &p.LastError,
		&p.ConsecutiveFailures, &p.Created, &p.Updated, &p.RetiredAt, &p.RetiredBy, &p.RetireReason)
	return p, normalize(err)
}

func (s *Store) ProxySubscriptions(ctx context.Context) ([]ProxySubscription, error) {
	rows, err := s.Pool.Query(ctx, "select "+proxySubscriptionColumns+" from proxy_subscriptions where retired_at is null order by created_at,id")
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
	return scanProxySubscription(s.Pool.QueryRow(ctx, "select "+proxySubscriptionColumns+" from proxy_subscriptions where id=$1 and retired_at is null", id))
}

func (s *Store) ProxySubscriptionByFingerprint(ctx context.Context, fingerprint []byte) (ProxySubscription, error) {
	return scanProxySubscription(s.Pool.QueryRow(ctx, "select "+proxySubscriptionColumns+" from proxy_subscriptions where url_fingerprint=$1", fingerprint))
}

// SaveProxySubscription stores the administrator-owned fields. The global
// subscription-update task owns cron; this write never changes that schedule.
func (s *Store) SaveProxySubscription(ctx context.Context, p ProxySubscription, create bool, a Audit) (ProxySubscription, error) {
	if create && p.ID == "" {
		p.ID = uuid.NewString()
	}
	err := s.mutate(ctx, a, func(tx pgx.Tx) error {
		if !create {
			var retired bool
			if err := tx.QueryRow(ctx, "select retired_at is not null from proxy_subscriptions where id=$1 for update", p.ID).Scan(&retired); err != nil {
				return normalize(err)
			}
			if retired {
				return ErrNotFound
			}
		}
		var nameTaken bool
		if err := tx.QueryRow(ctx, "select exists(select 1 from proxy_subscriptions where name=$2 and id<>$1)", p.ID, p.Name).Scan(&nameTaken); err != nil {
			return err
		}
		if nameTaken {
			return &FieldError{Path: "name", Reason: "a proxy subscription with this name already exists", Kind: ErrConflict}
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
where id=$1 and retired_at is null returning `+proxySubscriptionColumns,
				p.ID, p.Name, p.URLCiphertext, p.URLNonce, p.URLFingerprint, p.IntervalSeconds, p.Enabled))
		}
		if err != nil {
			return err
		}
		return nil
	})
	return p, err
}

// subscriptionLifecyclePayload records the stable subscription projection for
// a retire or purge audit row. The URL, ciphertext and nonce never enter it.
func subscriptionLifecyclePayload(reason *string, before ProxySubscription, nodes int) json.RawMessage {
	payload := map[string]any{
		"id": before.ID, "name": before.Name, "enabled": before.Enabled,
		"interval_seconds": before.IntervalSeconds, "nodes": nodes,
	}
	if before.RetiredAt != nil {
		payload["retired_at"] = *before.RetiredAt
	}
	if reason != nil {
		payload["reason"] = *reason
	}
	raw, _ := json.Marshal(payload)
	return raw
}

// RetireProxySubscription retires the subscription and every egress profile it
// owns in one transaction. The rows keep their identity, credentials and
// enabled flag; only the retired marker, released port and disabled runtime are
// written. There is no restore path. Repeating the call is idempotent.
func (s *Store) RetireProxySubscription(ctx context.Context, id string, reason *string, a Audit) (ProxySubscription, error) {
	var out ProxySubscription
	e := s.mutateWithAudit(ctx, &a, func(tx pgx.Tx) error {
		// Lock the parent first, matching ApplyProxySubscriptionRefresh. Otherwise a
		// refresh can hold the parent and wait for child rows while the retire holds
		// the child rows and waits for the parent.
		before, e := scanProxySubscription(tx.QueryRow(ctx, "select "+proxySubscriptionColumns+" from proxy_subscriptions where id=$1 for update", id))
		if e != nil {
			return e
		}
		var nodes int
		if e = tx.QueryRow(ctx, "select count(*) from egress_proxies where subscription_id=$1 and retired_at is null", id).Scan(&nodes); e != nil {
			return e
		}
		a.Payload = subscriptionLifecyclePayload(reason, before, nodes)
		if before.RetiredAt != nil {
			out = before
			return nil
		}
		if out, e = scanProxySubscription(tx.QueryRow(ctx, `
update proxy_subscriptions set retired_at=now(),retired_by=$2,retire_reason=$3,updated_at=now()
where id=$1 and retired_at is null returning `+proxySubscriptionColumns, id, a.Actor, reason)); e != nil {
			return e
		}
		_, e = tx.Exec(ctx, `
update egress_proxies set retired_at=now(),retired_by=$2,retire_reason=$3,
  inbound_port=null,runtime_state='disabled',swap_phase=null,updated_at=now()
where subscription_id=$1 and retired_at is null`, id, a.Actor, reason)
		return e
	})
	return out, e
}

// PurgeProxySubscription permanently deletes a retired subscription and its
// egress nodes. Any upstream binding blocks it with the full list; scheduled
// tasks, runs and usage history have no cascading foreign key and stay.
func (s *Store) PurgeProxySubscription(ctx context.Context, id string, reason *string, a Audit) error {
	return s.mutateWithAudit(ctx, &a, func(tx pgx.Tx) error {
		before, e := scanProxySubscription(tx.QueryRow(ctx, "select "+proxySubscriptionColumns+" from proxy_subscriptions where id=$1 for update", id))
		if e != nil {
			return e
		}
		var nodes int
		if e = tx.QueryRow(ctx, "select count(*) from egress_proxies where subscription_id=$1", id).Scan(&nodes); e != nil {
			return e
		}
		a.Payload = subscriptionLifecyclePayload(reason, before, nodes)
		if before.RetiredAt == nil {
			return ErrConflict
		}
		rows, e := tx.Query(ctx, `
select distinct b.upstream_id::text from egress_proxies p
join upstream_egress_proxies b on b.proxy_id=p.id
where p.subscription_id=$1 order by 1`, id)
		if e != nil {
			return e
		}
		refs := []Reference{}
		for rows.Next() {
			var ref string
			if e = rows.Scan(&ref); e != nil {
				rows.Close()
				return e
			}
			refs = append(refs, Reference{Kind: "upstream_binding", ID: ref})
		}
		e = rows.Err()
		rows.Close()
		if e != nil {
			return e
		}
		if len(refs) > 0 {
			return &ReferenceConflict{Refs: refs}
		}
		if _, e = tx.Exec(ctx, "delete from egress_proxies where subscription_id=$1", id); e != nil {
			if errors.Is(normalize(e), ErrReference) {
				return ErrConflict
			}
			return e
		}
		tag, e := tx.Exec(ctx, "delete from proxy_subscriptions where id=$1", id)
		if e == nil && tag.RowsAffected() == 0 {
			return ErrNotFound
		}
		if errors.Is(normalize(e), ErrReference) {
			return ErrConflict
		}
		return e
	})
}

// ProxySubscriptionURL decrypts the subscription URL for the refresher and the
// explicit reveal endpoint. List/detail views only receive a domain-masked
// projection from the handler.
func (s *Store) ProxySubscriptionURL(ctx context.Context, id string, master []byte) (string, error) {
	var ciphertext, nonce []byte
	if err := s.Pool.QueryRow(ctx, "select url_ciphertext,url_nonce from proxy_subscriptions where id=$1 and retired_at is null", id).Scan(&ciphertext, &nonce); err != nil {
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
where id=$1 and retired_at is null`, id, success, lastError)
		if err == nil && tag.RowsAffected() == 0 {
			var retired bool
			if err := tx.QueryRow(ctx, "select retired_at is not null from proxy_subscriptions where id=$1", id).Scan(&retired); err != nil {
				return normalize(err)
			}
			if retired {
				return nil
			}
			return ErrNotFound
		}
		return err
	})
}

// FinishScheduledTask closes one global task attempt. A successful attempt
// clears failures and uses the supplied next cron time; a failure increments
// the task failure counter and keeps the bounded retry time.
func (s *Store) FinishScheduledTask(ctx context.Context, key string, success bool, lastError *string, nextRunAt *time.Time, leaseToken *time.Time, preserveEdited bool, a Audit) error {
	status := "failed"
	if success {
		status = "succeeded"
	}
	return s.mutate(ctx, a, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `
update scheduled_tasks set
  next_run_at=case
    when not enabled then null
    when $7::boolean then case when $6::timestamptz is null or updated_at <= $6::timestamptz then $2::timestamptz else next_run_at end
    else $2::timestamptz
  end,
  last_finished_at=now(),
  last_status=$3,
  last_error=$4,
  consecutive_failures=case when $5 then 0 else consecutive_failures+1 end,
  lease_until=null,
  updated_at=now()
where key=$1 and ($6::timestamptz is null or last_started_at=$6)`, key, nextRunAt, status, lastError, success, leaseToken, preserveEdited)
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
	err := s.Pool.QueryRow(ctx, "select count(*) from egress_proxies where subscription_id=$1 and retired_at is null", id).Scan(&count)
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
where subscription_id = any($1::uuid[]) and retired_at is null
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
