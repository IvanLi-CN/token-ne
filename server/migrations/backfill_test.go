package migrations

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	_ "github.com/jackc/pgx/v5/stdlib"
	"github.com/pressly/goose/v3"
)

func TestPhaseTwoBackfill(t *testing.T) {
	base := os.Getenv("TEST_DATABASE_URL")
	if base == "" {
		t.Skip("TEST_DATABASE_URL not set")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()

	admin, e := sql.Open("pgx", base)
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() { admin.Close() })
	if e = admin.PingContext(ctx); e != nil {
		t.Fatalf("connect maintenance database: %v", e)
	}
	name := "p2_backfill_" + strings.ReplaceAll(uuid.NewString(), "-", "")
	if _, e = admin.ExecContext(ctx, "create database "+pgx.Identifier{name}.Sanitize()); e != nil {
		var pgErr *pgconn.PgError
		if errors.As(e, &pgErr) && pgErr.Code == "42501" {
			t.Skipf("database user cannot create databases: %v", e)
		}
		t.Fatalf("create database: %v", e)
	}
	t.Cleanup(func() {
		dropCtx, dropCancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer dropCancel()
		if _, dropErr := admin.ExecContext(dropCtx, "drop database if exists "+pgx.Identifier{name}.Sanitize()+" with (force)"); dropErr != nil {
			t.Logf("drop database %s: %v", name, dropErr)
		}
	})

	dsn, e := databaseDSN(base, name)
	if e != nil {
		t.Fatal(e)
	}
	db, e := sql.Open("pgx", dsn)
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() { db.Close() })

	provider, e := goose.NewProvider(goose.DialectPostgres, db, FS)
	if e != nil {
		t.Fatal(e)
	}
	if _, e = provider.UpTo(ctx, 5); e != nil {
		t.Fatalf("migrate to phase one schema: %v", e)
	}

	suffix := uuid.NewString()[:8]
	modelA, modelB := "backfill-a-"+suffix, "backfill-b-"+suffix
	if _, e = db.ExecContext(ctx, "insert into models(model_id,input_usd_per_mtok,cached_input_usd_per_mtok,output_usd_per_mtok) values($1,1.25,0.5,2.75),($2,null,null,3.5)", modelA, modelB); e != nil {
		t.Fatalf("insert phase-one models: %v", e)
	}

	if _, e = provider.Up(ctx); e != nil {
		t.Fatalf("migrate to latest schema: %v", e)
	}

	want := []struct {
		model, input, cached, output string
	}{
		{modelA, "1.250000", "0.500000", "2.750000"},
		{modelB, "", "", "3.500000"},
	}
	for _, w := range want {
		var count int
		if e = db.QueryRowContext(ctx, "select count(*) from price_revisions r join models m on m.price_ledger_id = r.ledger_id where m.model_id=$1", w.model).Scan(&count); e != nil {
			t.Fatal(e)
		}
		if count != 1 {
			t.Fatalf("model %s has %d revisions, want 1", w.model, count)
		}
		var revisionID, scope, source string
		var locked, upstreamNull bool
		var input, cached, output *string
		if e = db.QueryRowContext(ctx, `select r.id::text, r.scope, r.source, r.locked, r.upstream_id is null,
 r.input_usd_per_mtok::text, r.cached_input_usd_per_mtok::text, r.output_usd_per_mtok::text
from price_revisions r join models m on m.price_ledger_id = r.ledger_id where m.model_id=$1`, w.model).
			Scan(&revisionID, &scope, &source, &locked, &upstreamNull, &input, &cached, &output); e != nil {
			t.Fatal(e)
		}
		if scope != "global" || source != "manual" || locked || !upstreamNull {
			t.Fatalf("model %s revision scope=%s source=%s locked=%v upstream_null=%v, want global/manual/false/true", w.model, scope, source, locked, upstreamNull)
		}
		if got := deref(input); got != w.input {
			t.Fatalf("model %s input price = %q, want %q", w.model, got, w.input)
		}
		if got := deref(cached); got != w.cached {
			t.Fatalf("model %s cached input price = %q, want %q", w.model, got, w.cached)
		}
		if got := deref(output); got != w.output {
			t.Fatalf("model %s output price = %q, want %q", w.model, got, w.output)
		}
		var billingID, billingScope, ledgerName, revisionScope string
		if e = db.QueryRowContext(ctx, `select m.billing_revision_id::text, m.billing_revision_scope, l.name, r.scope
from models m join price_revisions r on r.id = m.billing_revision_id join price_ledgers l on l.id = r.ledger_id
where m.model_id=$1`, w.model).
			Scan(&billingID, &billingScope, &ledgerName, &revisionScope); e != nil {
			t.Fatalf("model %s billing revision: %v", w.model, e)
		}
		if billingID != revisionID || ledgerName != w.model || revisionScope != "global" || billingScope != "global" {
			t.Fatalf("model %s billing revision = %s (%s/%s), want %s (global/global)", w.model, billingID, ledgerName, revisionScope, revisionID)
		}
	}

	rows, e := db.QueryContext(ctx, "select column_name, udt_name, is_nullable from information_schema.columns where table_schema='public' and table_name='usage_events' and column_name in ('resolved_model','price_revision_id')")
	if e != nil {
		t.Fatal(e)
	}
	defer rows.Close()
	usageColumns := map[string]string{}
	for rows.Next() {
		var column, udt, nullable string
		if e = rows.Scan(&column, &udt, &nullable); e != nil {
			t.Fatal(e)
		}
		usageColumns[column] = udt + "/" + nullable
	}
	if e = rows.Err(); e != nil {
		t.Fatal(e)
	}
	for column, wantType := range map[string]string{"resolved_model": "text/YES", "price_revision_id": "uuid/YES"} {
		if got := usageColumns[column]; got != wantType {
			t.Fatalf("usage_events.%s = %q, want %q", column, got, wantType)
		}
	}
}

func databaseDSN(base, name string) (string, error) {
	u, e := url.Parse(base)
	if e != nil {
		return "", e
	}
	if u.Scheme != "postgres" && u.Scheme != "postgresql" {
		return "", fmt.Errorf("unsupported TEST_DATABASE_URL scheme %q", u.Scheme)
	}
	u.Path = "/" + name
	return u.String(), nil
}

func deref(v *string) string {
	if v == nil {
		return ""
	}
	return *v
}

// The binding migration decides what upstream model every existing row keeps
// sending after the upgrade, and it also decides whether a disabled binding
// stays disabled. Both are in-flight behaviour on the first snapshot this
// control plane renders, so they are checked against the v1 resolution rules
// rather than against the new schema's shape.
func TestUpstreamModelBindingBackfillPreservesV1Resolution(t *testing.T) {
	base := os.Getenv("TEST_DATABASE_URL")
	if base == "" {
		t.Skip("TEST_DATABASE_URL not set")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	admin, e := sql.Open("pgx", base)
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() { admin.Close() })
	name := "bind_backfill_" + strings.ReplaceAll(uuid.NewString(), "-", "")
	if _, e = admin.ExecContext(ctx, "create database "+pgx.Identifier{name}.Sanitize()); e != nil {
		var pgErr *pgconn.PgError
		if errors.As(e, &pgErr) && pgErr.Code == "42501" {
			t.Skipf("database user cannot create databases: %v", e)
		}
		t.Fatalf("create database: %v", e)
	}
	t.Cleanup(func() {
		dropCtx, dropCancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer dropCancel()
		if _, dropErr := admin.ExecContext(dropCtx, "drop database if exists "+pgx.Identifier{name}.Sanitize()+" with (force)"); dropErr != nil {
			t.Logf("drop database %s: %v", name, dropErr)
		}
	})
	dsn, e := databaseDSN(base, name)
	if e != nil {
		t.Fatal(e)
	}
	db, e := sql.Open("pgx", dsn)
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() { db.Close() })
	provider, e := goose.NewProvider(goose.DialectPostgres, db, FS)
	if e != nil {
		t.Fatal(e)
	}
	if _, e = provider.UpTo(ctx, 13); e != nil {
		t.Fatalf("migrate to the column set that still has the v1 fields: %v", e)
	}

	suffix := uuid.NewString()[:8]
	upstream := uuid.NewString()
	// Four cases, each a distinct rung of the v1 fallback or the weight gate:
	// explicit name, model-level default, bare model id, and weight 0.
	explicit, viaDefault, bare, disabled := "bind-explicit-"+suffix, "bind-default-"+suffix, "bind-bare-"+suffix, "bind-off-"+suffix
	if _, e = db.ExecContext(ctx, `insert into models(model_id,default_upstream_model) values($1,null),($2,$5),($3,null),($4,null)`,
		explicit, viaDefault, bare, disabled, "default-name-"+suffix); e != nil {
		t.Fatalf("insert models: %v", e)
	}
	if _, e = db.ExecContext(ctx, `insert into upstreams(id,name,base_url,auth_style,api_key_ciphertext,api_key_nonce,api_key_hint)
 values($1,$2,'https://upstream.example.test','bearer','x',decode(repeat('00',12),'hex'),'hint')`, upstream, "bind-upstream-"+suffix); e != nil {
		t.Fatalf("insert upstream: %v", e)
	}
	if _, e = db.ExecContext(ctx, `insert into upstream_models(upstream_id,model_id,upstream_model_name,enabled,priority,weight) values
 ($1,$2,$6,true,100,100),
 ($1,$3,null,true,100,100),
 ($1,$4,null,true,100,100),
 ($1,$5,null,true,100,0)`, upstream, explicit, viaDefault, bare, disabled, "real-"+suffix); e != nil {
		t.Fatalf("insert bindings: %v", e)
	}

	if _, e = provider.Up(ctx); e != nil {
		t.Fatalf("migrate to latest: %v", e)
	}

	for _, tc := range []struct {
		model, wantID string
		wantTier      string
		note          string
	}{
		{explicit, "real-" + suffix, "", "explicit upstream_model_name wins, as it did in v1"},
		{viaDefault, "default-name-" + suffix, "", "the model-level default is folded in, not dropped"},
		{bare, bare, "", "no override anywhere falls back to the system model id"},
		{disabled, disabled, "disabled", "weight 0 was an off switch in v1 and must stay off"},
	} {
		var gotID string
		var gotTier *string
		if e = db.QueryRowContext(ctx, "select upstream_model_id,tier from upstream_models where upstream_id=$1 and model_id=$2", upstream, tc.model).
			Scan(&gotID, &gotTier); e != nil {
			t.Fatalf("%s: %v", tc.model, e)
		}
		if gotID != tc.wantID {
			t.Fatalf("%s: upstream_model_id = %q, want %q (%s)", tc.model, gotID, tc.wantID, tc.note)
		}
		got := "NULL"
		if gotTier != nil {
			got = *gotTier
		}
		if (tc.wantTier == "" && gotTier != nil) || (tc.wantTier != "" && got != tc.wantTier) {
			t.Fatalf("%s: tier = %s, want %s (%s)", tc.model, got, tc.wantTier, tc.note)
		}
	}
}

// The proof columns arrived after several instances had already stopped. The
// migration may only reconstruct a proof from facts the database already holds:
// a stopped instance at weight zero, a zero/inflight-free last status, and a
// completed retiring deployment written immediately after that observation.
func TestCorePruneProofBackfill(t *testing.T) {
	base := os.Getenv("TEST_DATABASE_URL")
	if base == "" {
		t.Skip("TEST_DATABASE_URL not set")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()

	admin, e := sql.Open("pgx", base)
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() { admin.Close() })
	if e = admin.PingContext(ctx); e != nil {
		t.Fatalf("connect maintenance database: %v", e)
	}
	name := "prune_proof_" + strings.ReplaceAll(uuid.NewString(), "-", "")
	if _, e = admin.ExecContext(ctx, "create database "+pgx.Identifier{name}.Sanitize()); e != nil {
		var pgErr *pgconn.PgError
		if errors.As(e, &pgErr) && pgErr.Code == "42501" {
			t.Skipf("database user cannot create databases: %v", e)
		}
		t.Fatalf("create database: %v", e)
	}
	t.Cleanup(func() {
		dropCtx, dropCancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer dropCancel()
		if _, dropErr := admin.ExecContext(dropCtx, "drop database if exists "+pgx.Identifier{name}.Sanitize()+" with (force)"); dropErr != nil {
			t.Logf("drop database %s: %v", name, dropErr)
		}
	})
	dsn, e := databaseDSN(base, name)
	if e != nil {
		t.Fatal(e)
	}
	db, e := sql.Open("pgx", dsn)
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() { db.Close() })

	provider, e := goose.NewProvider(goose.DialectPostgres, db, FS)
	if e != nil {
		t.Fatal(e)
	}
	if _, e = provider.UpTo(ctx, 22); e != nil {
		t.Fatalf("migrate to the proof columns: %v", e)
	}

	now := time.Now().UTC().Truncate(time.Second)
	version, own := uuid.NewString(), uuid.NewString()
	if _, e = db.ExecContext(ctx, `insert into core_versions(id,version,image_ref,protocol_version,config_schema_min,config_schema_max) values($1,'0.0.1','ghcr.io/x/core:0.0.1',1,1,1)`, version); e != nil {
		t.Fatalf("insert version: %v", e)
	}
	retired, replayed, pending, nonzero, legacy, running := uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString()
	stoppedWeight, drainingOnly, inflightOnly, prunedRow, createdAfter, legacyForced, legacyBlocked := uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString()
	unverifiedLegacy, late, early, forced, proven, legacyInflight, legacyNonzero, nonzeroJSON, legacyNonzeroColumn := uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString()

	insertDep := func(state string, created, updated time.Time, from ...string) {
		weights := map[string]int{}
		for _, instance := range from {
			weights[instance] = 100
		}
		raw, marshalErr := json.Marshal(map[string]any{"from_weights": weights})
		if marshalErr != nil {
			t.Fatal(marshalErr)
		}
		if _, execErr := db.ExecContext(ctx, `insert into core_deployments(id,from_version_id,to_version_id,state,target_weights,progress,created_at,updated_at) values($1,null,$2,$3,'{}'::jsonb,$4::jsonb,$5,$6)`, uuid.NewString(), version, state, raw, created, updated); execErr != nil {
			t.Fatalf("insert deployment: %v", execErr)
		}
	}
	if _, e = db.ExecContext(ctx, `insert into core_deployments(id,from_version_id,to_version_id,state,target_weights,progress,created_at,updated_at) values($1,null,$2,'completed','{}','{}'::jsonb,$3,$3)`, own, version, now.Add(-6*time.Hour)); e != nil {
		t.Fatalf("insert owner deployment: %v", e)
	}
	insertDep("completed", now.Add(-4*time.Hour), now.Add(-2*time.Hour+time.Second), retired)
	insertDep("completed", now.Add(-4*time.Hour), now.Add(-3*time.Hour+time.Second), replayed)
	insertDep("completed", now.Add(-4*time.Hour), now.Add(-2*time.Hour+time.Second), nonzero, nonzeroJSON, running, proven)

	insertDep("draining", now.Add(-4*time.Hour), now.Add(-2*time.Hour+time.Second), pending)
	insertDep("completed", now.Add(-4*time.Hour), now.Add(-90*time.Minute), late)
	insertDep("completed", now.Add(-4*time.Hour), now.Add(-3*time.Hour), early)
	insertDep("completed", now.Add(-4*time.Hour), now.Add(-2*time.Hour+time.Second), forced)
	insertDep("completed", now.Add(-4*time.Hour), now.Add(-2*time.Hour+time.Second), stoppedWeight, drainingOnly, inflightOnly, prunedRow)
	insertDep("completed", now.Add(-118*time.Minute), now.Add(-117*time.Minute), createdAfter)
	if _, e = db.ExecContext(ctx, `insert into audit_events(id,actor,action,target_type,target_id) values($1,'operator','core.instance.force_drain','core_instance',$2)`, uuid.NewString(), forced); e != nil {
		t.Fatalf("insert force-drain audit: %v", e)
	}
	if _, e = db.ExecContext(ctx, `insert into audit_events(id,actor,action,target_type,target_id) values($1,'operator','core.instance.force_drain','core_instance',$2)`, uuid.NewString(), legacyForced); e != nil {
		t.Fatalf("insert legacy force-drain audit: %v", e)
	}
	status := `{"inflight":0,"spool":{"unacked_events":0}}`
	blocked := now.Add(-30 * time.Minute)
	insert := `insert into core_instances(id,version_id,container_name,address,weight,state,inflight,control_status,observed_at,last_heartbeat_at,draining_started_at,stopped_at,cleanup_blocked_at,lifecycle_error,deployment_id,spool_unacked,spool_zero_at) values($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12,$13,$14,$15,$16,$17)`
	if _, e = db.ExecContext(ctx, insert, retired, version, "core-retired", "core-retired:8080", 0, "stopped", 0, status, now.Add(-2*time.Hour), nil, now.Add(-3*time.Hour), nil, blocked, nil, own, int64(0), nil); e != nil {
		t.Fatal(e)
	}
	if _, e = db.ExecContext(ctx, insert, replayed, version, "core-replayed", "core-replayed:8080", 0, "stopped", 0, status, now.Add(-3*time.Hour), nil, now.Add(-time.Minute), now.Add(-2*time.Hour), blocked, nil, own, int64(0), nil); e != nil {
		t.Fatal(e)
	}
	if _, e = db.ExecContext(ctx, insert, pending, version, "core-pending", "core-pending:8080", 0, "stopped", 0, status, now.Add(-2*time.Hour), nil, now.Add(-3*time.Hour), now.Add(-time.Hour), nil, nil, own, int64(0), nil); e != nil {
		t.Fatal(e)
	}

	if _, e = db.ExecContext(ctx, insert, nonzero, version, "core-nonzero", "core-nonzero:8080", 0, "stopped", 0, status, now.Add(-2*time.Hour), nil, now.Add(-3*time.Hour), now.Add(-time.Hour), nil, nil, own, int64(2), nil); e != nil {
		t.Fatal(e)
	}
	if _, e = db.ExecContext(ctx, insert, nonzeroJSON, version, "core-nonzero-json", "core-nonzero-json:8080", 0, "stopped", 0, `{"inflight":0,"spool":{"unacked_events":2}}`, now.Add(-2*time.Hour), nil, now.Add(-3*time.Hour), now.Add(-time.Hour), nil, nil, own, int64(0), nil); e != nil {
		t.Fatal(e)
	}
	if _, e = db.ExecContext(ctx, insert, legacy, version, "token-ne-core", "token-ne-core:8080", 0, "stopped", 0, status, now.Add(-2*time.Hour), now.Add(-3*time.Hour), nil, nil, nil, "legacy Compose core retired", nil, int64(0), nil); e != nil {
		t.Fatal(e)
	}
	if _, e = db.ExecContext(ctx, insert, legacyInflight, version, "token-ne-core-inflight", "token-ne-core-inflight:8080", 0, "stopped", 0, `{"inflight":1,"spool":{"unacked_events":0}}`, now.Add(-2*time.Hour), now.Add(-3*time.Hour), nil, nil, nil, "legacy Compose core retired", nil, int64(0), nil); e != nil {
		t.Fatal(e)
	}

	if _, e = db.ExecContext(ctx, insert, legacyNonzero, version, "token-ne-core-nonzero", "token-ne-core-nonzero:8080", 0, "stopped", 0, `{"inflight":0,"spool":{"unacked_events":2}}`, now.Add(-2*time.Hour), now.Add(-3*time.Hour), nil, nil, nil, "legacy Compose core retired", nil, int64(0), nil); e != nil {
		t.Fatal(e)
	}
	if _, e = db.ExecContext(ctx, insert, legacyNonzeroColumn, version, "token-ne-core-nonzero-column", "token-ne-core-nonzero-column:8080", 0, "stopped", 0, status, now.Add(-2*time.Hour), now.Add(-3*time.Hour), nil, nil, nil, "legacy Compose core retired", nil, int64(2), nil); e != nil {
		t.Fatal(e)
	}
	if _, e = db.ExecContext(ctx, insert, running, version, "core-running", "core-running:8080", 100, "running", 0, status, now.Add(-2*time.Hour), nil, nil, nil, nil, nil, own, int64(0), nil); e != nil {
		t.Fatal(e)
	}
	if _, e = db.ExecContext(ctx, insert, unverifiedLegacy, version, "token-ne-core-stopped", "token-ne-core-stopped:8080", 0, "stopped", 0, status, now.Add(-2*time.Hour), now.Add(-2*time.Hour), nil, now.Add(-time.Hour), nil, "legacy Compose core retired", nil, int64(0), nil); e != nil {
		t.Fatal(e)
	}
	if _, e = db.ExecContext(ctx, insert, late, version, "core-late", "core-late:8080", 0, "stopped", 0, status, now.Add(-2*time.Hour), nil, now.Add(-3*time.Hour), now.Add(-time.Hour), nil, nil, own, int64(0), nil); e != nil {
		t.Fatal(e)
	}
	if _, e = db.ExecContext(ctx, insert, early, version, "core-early", "core-early:8080", 0, "stopped", 0, status, now.Add(-2*time.Hour), nil, now.Add(-3*time.Hour), now.Add(-time.Hour), nil, nil, own, int64(0), nil); e != nil {
		t.Fatal(e)
	}
	if _, e = db.ExecContext(ctx, insert, forced, version, "core-forced", "core-forced:8080", 0, "stopped", 0, status, now.Add(-2*time.Hour), nil, now.Add(-3*time.Hour), now.Add(-time.Hour), nil, nil, own, int64(0), nil); e != nil {
		t.Fatal(e)
	}
	if _, e = db.ExecContext(ctx, insert, proven, version, "core-proven", "core-proven:8080", 0, "stopped", 0, status, now.Add(-2*time.Hour), nil, now.Add(-3*time.Hour), now.Add(-time.Hour), nil, nil, own, int64(0), now.Add(-90*time.Minute)); e != nil {
		t.Fatal(e)
	}
	if _, e = db.ExecContext(ctx, insert, stoppedWeight, version, "core-stopped-weight", "core-stopped-weight:8080", 100, "stopped", 0, status, now.Add(-2*time.Hour), nil, now.Add(-3*time.Hour), now.Add(-time.Hour), nil, nil, own, int64(0), nil); e != nil {
		t.Fatal(e)
	}
	if _, e = db.ExecContext(ctx, insert, drainingOnly, version, "core-draining", "core-draining:8080", 0, "draining", 0, status, now.Add(-2*time.Hour), nil, now.Add(-3*time.Hour), now.Add(-time.Hour), nil, nil, own, int64(0), nil); e != nil {
		t.Fatal(e)
	}
	if _, e = db.ExecContext(ctx, insert, inflightOnly, version, "core-inflight", "core-inflight:8080", 0, "stopped", 0, `{"inflight":1,"spool":{"unacked_events":0}}`, now.Add(-2*time.Hour), nil, now.Add(-3*time.Hour), now.Add(-time.Hour), nil, nil, own, int64(0), nil); e != nil {
		t.Fatal(e)
	}
	if _, e = db.ExecContext(ctx, insert, prunedRow, version, "core-pruned", "core-pruned:8080", 0, "stopped", 0, status, now.Add(-2*time.Hour), nil, now.Add(-3*time.Hour), now.Add(-time.Hour), nil, nil, own, int64(0), nil); e != nil {
		t.Fatal(e)
	}
	if _, e = db.ExecContext(ctx, `update core_instances set pruned_at=now()-interval '1 hour' where id=$1`, prunedRow); e != nil {
		t.Fatal(e)
	}
	if _, e = db.ExecContext(ctx, insert, createdAfter, version, "core-created-after", "core-created-after:8080", 0, "stopped", 0, status, now.Add(-2*time.Hour), nil, now.Add(-3*time.Hour), now.Add(-time.Hour), nil, nil, own, int64(0), nil); e != nil {
		t.Fatal(e)
	}
	if _, e = db.ExecContext(ctx, insert, legacyForced, version, "token-ne-core-forced", "token-ne-core-forced:8080", 0, "stopped", 0, status, now.Add(-2*time.Hour), now.Add(-3*time.Hour), nil, now.Add(-time.Hour), nil, "legacy Compose core retired", nil, int64(0), nil); e != nil {
		t.Fatal(e)
	}
	if _, e = db.ExecContext(ctx, insert, legacyBlocked, version, "token-ne-core-blocked", "token-ne-core-blocked:8080", 0, "stopped", 0, status, now.Add(-2*time.Hour), now.Add(-3*time.Hour), nil, now.Add(-time.Hour), blocked, "legacy Compose core retired", nil, int64(0), nil); e != nil {
		t.Fatal(e)
	}

	if _, e = provider.Up(ctx); e != nil {
		t.Fatalf("apply the proof backfill: %v", e)
	}

	read := func(id string) (zero, anchor, stoppedAt, blockedAt sql.NullTime) {
		t.Helper()
		if e := db.QueryRowContext(ctx, `select spool_zero_at, draining_started_at, stopped_at, cleanup_blocked_at from core_instances where id=$1`, id).
			Scan(&zero, &anchor, &stoppedAt, &blockedAt); e != nil {
			t.Fatal(e)
		}
		return zero, anchor, stoppedAt, blockedAt
	}

	zero, anchor, stoppedAt, blockedAt := read(retired)
	if !zero.Valid || !zero.Time.Equal(now.Add(-2*time.Hour)) || !anchor.Valid || !anchor.Time.Equal(now.Add(-3*time.Hour)) || !stoppedAt.Valid || !stoppedAt.Time.Equal(now.Add(-2*time.Hour)) || blockedAt.Valid {
		t.Fatalf("retired proof = %v/%v/%v blocked=%v, want the recorded drain and stop", zero, anchor, stoppedAt, blockedAt)
	}
	zero, anchor, stoppedAt, blockedAt = read(replayed)
	if !zero.Valid || !zero.Time.Equal(now.Add(-3*time.Hour)) || !anchor.Valid || !anchor.Time.Equal(now.Add(-3*time.Hour)) || !stoppedAt.Valid || !stoppedAt.Time.Equal(now.Add(-2*time.Hour)) || blockedAt.Valid {
		t.Fatalf("replay-overwritten proof = %v/%v/%v blocked=%v, want the observation anchor", zero, anchor, stoppedAt, blockedAt)
	}
	zero, anchor, stoppedAt, blockedAt = read(legacy)
	if !zero.Valid || !zero.Time.Equal(now.Add(-2*time.Hour)) || !anchor.Valid || !anchor.Time.Equal(now.Add(-2*time.Hour)) || !stoppedAt.Valid || !stoppedAt.Time.Equal(now.Add(-2*time.Hour)) || blockedAt.Valid {
		t.Fatalf("legacy proof = %v/%v/%v, want the retirement verification", zero, anchor, stoppedAt)
	}
	for _, id := range []string{pending, nonzero, running, unverifiedLegacy, late, early, forced} {
		if zero, _, _, _ := read(id); zero.Valid {
			t.Fatalf("unprovable row %s received a proof", id)
		}
	}
	for _, id := range []string{stoppedWeight, drainingOnly, inflightOnly, prunedRow, createdAfter, legacyForced, legacyInflight, legacyNonzero, nonzeroJSON, legacyNonzeroColumn} {

		if zero, _, _, _ := read(id); zero.Valid {
			t.Fatalf("unprovable row %s received a proof", id)
		}
	}
	if zero, anchor, stoppedAt, blockedAt = read(legacyBlocked); !zero.Valid || !zero.Time.Equal(now.Add(-2*time.Hour)) || !anchor.Valid || !anchor.Time.Equal(now.Add(-2*time.Hour)) || !stoppedAt.Valid || !stoppedAt.Time.Equal(now.Add(-time.Hour)) || blockedAt.Valid {
		t.Fatalf("blocked legacy proof = %v/%v/%v blocked=%v, want the retirement verification", zero, anchor, stoppedAt, blockedAt)
	}
	if zero, _, stoppedAt, _ = read(proven); !zero.Valid || !zero.Time.Equal(now.Add(-90*time.Minute)) || !stoppedAt.Valid || !stoppedAt.Time.Equal(now.Add(-time.Hour)) {
		t.Fatalf("existing proof %v/%v was rewritten", zero, stoppedAt)
	}
}
