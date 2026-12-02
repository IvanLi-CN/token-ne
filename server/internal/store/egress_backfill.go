package store

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"

	"github.com/IvanLi-CN/token-ne/server/internal/auth"
	"github.com/IvanLi-CN/token-ne/server/internal/proxyimport"
)

// BackfillEgressNodeKeys gives legacy manual profiles the same identity hash as
// newly imported manual nodes. It is idempotent and only touches rows whose
// node_key is still NULL.
func (s *Store) BackfillEgressNodeKeys(ctx context.Context, master []byte) error {
	rows, err := s.Pool.Query(ctx, `
select id::text,protocol,server,port,transport::text,tls::text,credentials_ciphertext,credentials_nonce
from egress_proxies where source='manual' and node_key is null`)
	if err != nil {
		if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
			slog.Warn("egress node key backfill skipped after startup deadline")
			return nil
		}
		return normalize(err)
	}
	type row struct {
		id         string
		node       proxyimport.Node
		ciphertext []byte
		nonce      []byte
	}
	var pending []row
	for rows.Next() {
		var item row
		var transport, tlsOptions string
		if err := rows.Scan(&item.id, &item.node.Protocol, &item.node.Server, &item.node.Port, &transport, &tlsOptions,
			&item.ciphertext, &item.nonce); err != nil {
			rows.Close()
			return err
		}
		item.node.Transport = json.RawMessage(transport)
		item.node.TLS = json.RawMessage(tlsOptions)
		pending = append(pending, item)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()
	for _, item := range pending {
		if len(item.ciphertext) > 0 {
			plain, err := auth.Decrypt(master, item.ciphertext, item.nonce)
			if err != nil {
				slog.Warn("egress profile credentials cannot be decrypted; leaving node_key unset", "id", item.id, "error", err)
				continue
			}
			item.node.Credentials = json.RawMessage(plain)
			item.node.HasCredentials = true
		}
		if ctx.Err() != nil {
			slog.Warn("egress node key backfill skipped after startup deadline")
			return nil
		}
		if _, err := s.Pool.Exec(ctx, `update egress_proxies set node_key=$2
			where id=$1 and node_key is null
			  and protocol=$3 and server=$4 and port=$5 and transport=$6::jsonb and tls=$7::jsonb
			  and credentials_ciphertext is not distinct from $8 and credentials_nonce is not distinct from $9`,
			item.id, proxyimport.Identity(item.node), item.node.Protocol, item.node.Server, item.node.Port,
			string(item.node.Transport), string(item.node.TLS), item.ciphertext, item.nonce); err != nil {
			// A legacy duplicate must not prevent startup; leave it NULL and make
			// the collision visible to operators for manual reconciliation.
			if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
				slog.Warn("egress node key backfill skipped after startup deadline")
				return nil
			}
			if normalized := normalize(err); normalized == ErrConflict || normalized == ErrEgressProfileDuplicate {
				slog.Warn("egress profile has a duplicate node identity; leaving node_key unset", "id", item.id)
				continue
			}
			return err
		}
	}
	return nil
}
