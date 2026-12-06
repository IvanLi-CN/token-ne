package store

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/auth"
	"github.com/IvanLi-CN/token-ne/server/internal/proxyimport"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// ProxySubscriptionRefreshResult is the bounded diff summary of one refresh.
type ProxySubscriptionRefreshResult struct {
	Discovered int
	Added      int
	Updated    int
	Missing    int
	Rejected   int
}

type existingSubscriptionProfile struct {
	ID          string
	NodeKey     *string
	Enabled     bool
	Protocol    string
	Server      string
	Port        int
	Transport   string
	TLS         string
	Ciphertext  []byte
	Nonce       []byte
	SourceState string
	RetiredAt   *time.Time
}

func canonicalJSONText(raw string) string {
	var value any
	if err := json.Unmarshal([]byte(raw), &value); err != nil {
		return raw
	}
	encoded, err := json.Marshal(value)
	if err != nil {
		return raw
	}
	return string(encoded)
}

// ApplyProxySubscriptionRefresh applies one successfully parsed subscription
// snapshot. New nodes are created disabled; existing nodes are updated in place;
// nodes absent from a clean snapshot are marked missing and disabled, never deleted;
// a partially parsed snapshot keeps unseen rows untouched.
func (s *Store) ApplyProxySubscriptionRefresh(ctx context.Context, subscriptionID string, nodes []proxyimport.Node, rejected int, master []byte, a Audit) (ProxySubscriptionRefreshResult, error) {
	result := ProxySubscriptionRefreshResult{Discovered: len(nodes), Rejected: rejected}
	err := s.mutate(ctx, a, func(tx pgx.Tx) error {
		var subscriptionName string
		if err := tx.QueryRow(ctx, "select name from proxy_subscriptions where id=$1 and retired_at is null for update", subscriptionID).Scan(&subscriptionName); err != nil {
			return err
		}
		rows, err := tx.Query(ctx, `
select id::text,node_key,enabled,protocol,server,port,transport::text,tls::text,
  credentials_ciphertext,credentials_nonce,source_state,retired_at
from egress_proxies where subscription_id=$1 for update`, subscriptionID)
		if err != nil {
			return err
		}
		existing := map[string]existingSubscriptionProfile{}
		retiredKeys := map[string]bool{}
		for rows.Next() {
			var p existingSubscriptionProfile
			if err := rows.Scan(&p.ID, &p.NodeKey, &p.Enabled, &p.Protocol, &p.Server, &p.Port, &p.Transport, &p.TLS,
				&p.Ciphertext, &p.Nonce, &p.SourceState, &p.RetiredAt); err != nil {
				rows.Close()
				return err
			}
			if p.NodeKey != nil {
				if p.RetiredAt != nil {
					retiredKeys[*p.NodeKey] = true
					continue
				}
				existing[*p.NodeKey] = p
			}
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			return err
		}
		rows.Close()

		seen := make(map[string]bool, len(nodes))
		for _, node := range nodes {
			key := proxyimport.NormalizeName(node.Name, node.Protocol, node.Server, node.Port)
			sourceName := node.SourceName
			if sourceName == "" {
				sourceName = node.Name
			}
			seen[key] = true
			if retiredKeys[key] {
				// Retirement is irreversible: a refresh never revives a retired
				// node, even when the subscription still lists it.
				continue
			}
			transport := jsonString(node.Transport)
			tlsOptions := jsonString(node.TLS)
			old, ok := existing[key]
			var ciphertext, nonce []byte
			if node.HasCredentials {
				ciphertext, nonce, err = auth.Encrypt(master, string(node.Credentials))
				if err != nil {
					return err
				}
			}
			if !ok {
				name, err := availableSubscriptionProfileName(ctx, tx, subscriptionName, key)
				if err != nil {
					return err
				}
				_, err = tx.Exec(ctx, `
insert into egress_proxies(id,name,source,subscription_id,node_key,source_name,source_state,last_seen_at,
  protocol,server,port,transport,tls,credentials_ciphertext,credentials_nonce,enabled,inbound_port)
values($1,$2,'subscription',$3,$4,$5,'active',now(),$6,$7,$8,$9::jsonb,$10::jsonb,$11,$12,false,null)`,
					uuid.NewString(), name, subscriptionID, key, sourceName, node.Protocol, node.Server, node.Port,
					transport, tlsOptions, ciphertext, nonce)
				if err != nil {
					return err
				}
				result.Added++
				continue
			}
			credentialsChanged := node.HasCredentials
			if len(old.Ciphertext) > 0 {
				oldPlain, decryptErr := auth.Decrypt(master, old.Ciphertext, old.Nonce)
				credentialsChanged = decryptErr != nil || string(oldPlain) != string(node.Credentials)
			}
			if !credentialsChanged {
				ciphertext, nonce = old.Ciphertext, old.Nonce
			}
			changed := old.Protocol != node.Protocol || old.Server != node.Server || old.Port != node.Port ||
				canonicalJSONText(old.Transport) != canonicalJSONText(transport) ||
				canonicalJSONText(old.TLS) != canonicalJSONText(tlsOptions) || credentialsChanged
			_, err = tx.Exec(ctx, `
update egress_proxies set
  source_state='active',last_seen_at=now(),source_name=$10,
  protocol=$2,server=$3,port=$4,transport=$5::jsonb,tls=$6::jsonb,
  credentials_ciphertext=$7,credentials_nonce=$8,
  runtime_state=case when $9 and enabled then 'swapping' else runtime_state end,
  swap_phase=case when $9 and enabled then null else swap_phase end,
  updated_at=now()
where id=$1 and retired_at is null`, old.ID, node.Protocol, node.Server, node.Port, transport, tlsOptions, ciphertext, nonce, changed, sourceName)
			if err != nil {
				return err
			}
			if changed {
				result.Updated++
			}
		}
		// A partially parsed snapshot cannot prove that an unseen node was removed:
		// preserve the previous inventory until a clean parse succeeds.
		for key, old := range existing {
			if seen[key] || rejected > 0 {
				continue
			}
			if _, err := tx.Exec(ctx, `
update egress_proxies set source_state='missing',enabled=false,runtime_state='disabled',swap_phase=null,updated_at=now()
where id=$1`, old.ID); err != nil {
				return err
			}
			result.Missing++
		}
		_, err = tx.Exec(ctx, `
update proxy_subscriptions set last_refresh_at=now(),last_success_at=now(),last_error=null,
  consecutive_failures=0,updated_at=now() where id=$1`, subscriptionID)
		return err
	})
	return result, err
}

// status_reset_placeholder keeps the update simple; the column does not exist
// and is stripped below before reaching PostgreSQL.
func jsonString(raw json.RawMessage) string {
	if len(raw) == 0 || string(raw) == "null" {
		return "{}"
	}
	return string(raw)
}

func availableSubscriptionProfileName(ctx context.Context, tx pgx.Tx, subscription, name string) (string, error) {
	// EgressProxy.name is bounded to 128 characters. Reserve room for the
	// collision suffix so the concatenated subscription/source name cannot
	// produce a response that violates the OpenAPI schema.
	base := truncateRunes(subscription+" / "+name, 128-11)
	for attempt := range 8 {
		candidate := base
		if attempt > 0 {
			suffix := strings.ReplaceAll(uuid.NewString(), "-", "")[:8]
			candidate = truncateRunes(base+" ["+suffix+"]", 128)
		}
		var exists bool
		if err := tx.QueryRow(ctx, "select exists(select 1 from egress_proxies where name=$1)", candidate).Scan(&exists); err != nil {
			return "", err
		}
		if !exists {
			return candidate, nil
		}
	}
	return "", fmt.Errorf("could not allocate a unique profile name for %s", name)
}

func truncateRunes(value string, limit int) string {
	if limit < 0 {
		limit = 0
	}
	runes := []rune(value)
	if len(runes) <= limit {
		return value
	}
	return string(runes[:limit])
}
