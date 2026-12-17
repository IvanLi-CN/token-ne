package store

import (
	"context"
	"errors"
	"fmt"
	"net"
	"strings"
	"testing"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/usage"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
)

type fakeDB struct {
	DB
	tx *fakeTx
}

func (d fakeDB) Begin(context.Context) (pgx.Tx, error) { return d.tx, nil }

func (d fakeDB) QueryRow(ctx context.Context, q string, args ...any) pgx.Row {
	return d.tx.QueryRow(ctx, q, args...)
}

type boolRow bool

func (b boolRow) Scan(dst ...any) error { *dst[0].(*bool) = bool(b); return nil }

type fakeTx struct {
	pgx.Tx
	queries               []string
	args                  []any
	deleteErr, errorAudit error
	commit, rollback      bool
	row                   pgx.Row
	rowFor                func(string) pgx.Row
	systemStateMissing    bool
}

func (f *fakeTx) Exec(_ context.Context, q string, args ...any) (pgconn.CommandTag, error) {
	f.queries = append(f.queries, q)
	f.args = append(f.args, args...)
	if strings.HasPrefix(q, "insert into audit_events") {
		return pgconn.NewCommandTag("INSERT 0 1"), f.errorAudit
	}
	if strings.HasPrefix(q, "insert into upstream_models") {
		return pgconn.CommandTag{}, &pgconn.PgError{Code: "23503"}
	}
	return pgconn.NewCommandTag("DELETE 1"), f.deleteErr
}
func (f *fakeTx) QueryRow(_ context.Context, q string, _ ...any) pgx.Row {
	f.queries = append(f.queries, q)
	if f.rowFor != nil {
		if row := f.rowFor(q); row != nil {
			return row
		}
	}
	switch {
	case strings.Contains(q, "select exists(select 1 from upstreams"):
		return boolRow(true)
	case strings.Contains(q, "from unnest("):
		return fakeRowErr{pgx.ErrNoRows}
	case f.systemStateMissing && strings.Contains(q, "from system_state where key="):
		return fakeRowErr{pgx.ErrNoRows}
	default:
		return f.row
	}
}

func (f *fakeTx) Query(_ context.Context, q string, _ ...any) (pgx.Rows, error) {
	f.queries = append(f.queries, q)
	return emptyRows{}, nil
}

// emptyRows is a pgx.Rows with no results, used by reference lookups that find
// nothing to block the delete.
type emptyRows struct{}

func (emptyRows) Close()                                       {}
func (emptyRows) Err() error                                   { return nil }
func (emptyRows) CommandTag() pgconn.CommandTag                { return pgconn.CommandTag{} }
func (emptyRows) FieldDescriptions() []pgconn.FieldDescription { return nil }
func (emptyRows) Next() bool                                   { return false }
func (emptyRows) Scan(...any) error                            { return errors.New("no rows") }
func (emptyRows) Values() ([]any, error)                       { return nil, nil }
func (emptyRows) RawValues() [][]byte                          { return nil }
func (emptyRows) Conn() *pgx.Conn                              { return nil }
func (emptyRows) TypeMap() *pgtype.Map                         { return pgtype.NewMap() }
func (f *fakeTx) Commit(context.Context) error                 { f.commit = true; return nil }
func (f *fakeTx) Rollback(context.Context) error               { f.rollback = true; return nil }

type upstreamRow struct{}

func (upstreamRow) Scan(dst ...any) error {
	values := []any{"id", "upstream", "api_key", "https://example.com/v1", "bearer", "1234", true, "standard", 10000, 90000, 300000, 1, time.Now(), time.Now(), []byte{1}, []byte{2}, "sticky", nil, nil, nil, nil, `{"type":"manual"}`}
	for i, v := range values {
		switch p := dst[i].(type) {
		case *string:
			*p = v.(string)
		case *bool:
			*p = v.(bool)
		case *int:
			*p = v.(int)
		case *time.Time:
			*p = v.(time.Time)
		case *[]byte:
			*p = v.([]byte)
		}
	}
	return nil
}

type archivedUpstreamRow struct{}

func (archivedUpstreamRow) Scan(dst ...any) error {
	values := []any{"id", "upstream", "api_key", "http://192.168.1.20", "bearer", "1234", true, "standard", 10000, 90000, 300000, 1, time.Now(), time.Now(), []byte{1}, []byte{2}, "sticky", nil, nil, nil, nil, `{"type":"manual"}`, time.Now(), "tester", "repair"}
	for i, v := range values {
		switch p := dst[i].(type) {
		case *string:
			*p = v.(string)
		case *bool:
			*p = v.(bool)
		case *int:
			*p = v.(int)
		case *time.Time:
			*p = v.(time.Time)
		case **time.Time:
			if v == nil {
				*p = nil
			} else {
				t := v.(time.Time)
				*p = &t
			}
		case **string:
			if v == nil {
				*p = nil
			} else {
				s := v.(string)
				*p = &s
			}
		case *[]byte:
			*p = v.([]byte)
		}
	}
	return nil
}
func TestDeleteRestriction(t *testing.T) {
	tx := &fakeTx{deleteErr: &pgconn.PgError{Code: "23503"}}
	s := &Store{Pool: fakeDB{tx: tx}}
	if e := s.Delete(context.Background(), "model", "model", Audit{}); !errors.Is(e, ErrConflict) {
		t.Fatalf("got %v", e)
	}
	if tx.commit || !tx.rollback || len(tx.queries) != 2 {
		t.Fatal("restricted delete committed")
	}
}
func TestMutationAuditAtomic(t *testing.T) {
	for _, fail := range []bool{false, true} {
		tx := &fakeTx{}
		if fail {
			tx.errorAudit = errors.New("audit failed")
		}
		s := &Store{Pool: fakeDB{tx: tx}}
		e := s.Delete(context.Background(), "upstream", "id", Audit{})
		if (e != nil) != fail || tx.commit == fail || len(tx.queries) != 4 {
			t.Fatalf("audit transaction fail=%v: %v", fail, e)
		}
	}
}
func TestStreamUsageInjectionStorage(t *testing.T) {
	tx := &fakeTx{row: boolRow(true)}
	s := &Store{Pool: fakeDB{tx: tx}}
	enabled, e := s.StreamUsageInjection(context.Background())
	if e != nil || !enabled || len(tx.queries) != 1 || !strings.Contains(tx.queries[0], "system_state") {
		t.Fatalf("read switch: %v %v %v", enabled, e, tx.queries)
	}
	missing := &Store{Pool: fakeDB{tx: &fakeTx{row: fakeRowErr{pgx.ErrNoRows}}}}
	if _, e = missing.StreamUsageInjection(context.Background()); !errors.Is(e, ErrNotFound) {
		t.Fatalf("absent switch must map to ErrNotFound: %v", e)
	}
	write := &fakeTx{}
	if e = (&Store{Pool: fakeDB{tx: write}}).SetStreamUsageInjection(context.Background(), false, Audit{ID: auditID()}); e != nil {
		t.Fatal(e)
	}
	if !write.commit || len(write.queries) != 2 || !strings.HasPrefix(write.queries[0], "insert into system_state") || !strings.HasPrefix(write.queries[1], "insert into audit_events") {
		t.Fatalf("write switch transaction: %v", write.queries)
	}
}

type fakeRowErr struct{ err error }

func (r fakeRowErr) Scan(...any) error { return r.err }

func auditID() string { return "0193f0c2-7b1a-7c3e-9f00-0000000000aa" }
func TestUpstreamReplacementRollback(t *testing.T) {
	tx := &fakeTx{row: upstreamRow{}, systemStateMissing: true}
	s := &Store{Pool: fakeDB{tx: tx}}
	_, e := s.SaveUpstream(context.Background(), Upstream{ID: "id", Models: []Capability{{ModelID: "missing"}}}, false, Audit{}, true)
	if !errors.Is(e, ErrReference) || tx.commit || !tx.rollback {
		t.Fatal("invalid replacement must roll back")
	}
	// 池替换是这一段事务的附加语句，所以只断言这些语句都在同一事务内且顺序不变。
	joined := strings.Join(tx.queries, "\n")
	ordered := []string{
		"pg_advisory_xact_lock",
		"from system_state where key=",
		"update upstreams set",
		"select exists(select 1 from upstreams",
		"from unnest(",
		"update upstream_models",
		"insert into upstream_models",
	}
	at := 0
	for _, want := range ordered {
		next := strings.Index(joined[at:], want)
		if next < 0 {
			t.Fatalf("capabilities must be replaced within the parent transaction: %v", tx.queries)
		}
		at += next + len(want)
	}
	for _, query := range tx.queries {
		if strings.Contains(query, "delete from upstream_models") {
			t.Fatal("bindings must be tombstoned, never deleted")
		}
	}
}
func TestNormalize(t *testing.T) {
	for _, tc := range []struct{ input, want error }{{pgx.ErrNoRows, ErrNotFound}, {&pgconn.PgError{Code: "23505"}, ErrConflict}, {&pgconn.PgError{Code: "23503"}, ErrReference}} {
		if !errors.Is(normalize(tc.input), tc.want) {
			t.Fatal(tc.input)
		}
	}
}

type countRow int

func (n countRow) Scan(dst ...any) error { *dst[0].(*int) = int(n); return nil }

type usageTxFake struct {
	pgx.Tx
	commitErr         error
	committed, rolled bool
	existing          bool
	lastInsert        []byte
	priceJSON         []byte
	dirtyHours        []time.Time
	dirtyExecs        int
	insertArgs        []any
}

func (t *usageTxFake) QueryRow(_ context.Context, q string, _ ...any) pgx.Row {
	switch {
	case strings.Contains(q, "exists(select 1 from core_instances"):
		return usageRow{values: []any{true}}
	case strings.Contains(q, "jsonb_object_agg(bm.model_id"):
		data := t.priceJSON
		if data == nil {
			data = []byte(`{"Bindings":{"gpt-5":[{"LedgerID":"ledger-1","EffectiveAt":"0001-01-01T00:00:00Z","ReleasedAt":null}]},"Ledgers":{"ledger-1":{"Input":"0","Cached":"0","CacheWrite":"0","AudioIn":"0","AudioOut":"0","Reasoning":"0","Output":"0"}}}`)
		}
		return usageRow{values: []any{data}}
	case strings.Contains(q, "array(select event_id"):
		ids := []string{}
		if t.existing {
			ids = []string{"0193f0c2-7b1a-7c3e-9f00-000000000001"}
		}
		return usageRow{values: []any{ids, []string{}, []byte(`{}`), []string{"0.2.0"}}}
	default:
		return usageRow{err: errors.New("unexpected query")}
	}
}
func (t *usageTxFake) Query(_ context.Context, q string, args ...any) (pgx.Rows, error) {
	if !strings.Contains(q, "on conflict (event_id) do nothing") {
		return nil, errors.New("usage insert is not idempotent")
	}
	if len(args) == 1 {
		t.lastInsert, _ = args[0].([]byte)
	}
	t.insertArgs = args
	ids := []string{}
	if !t.existing {
		ids = []string{"0193f0c2-7b1a-7c3e-9f00-000000000001"}
	}
	return &usageRows{ids: ids}, nil
}
func (t *usageTxFake) Exec(_ context.Context, q string, args ...any) (pgconn.CommandTag, error) {
	if strings.Contains(q, "usage_rollup_dirty_hours") {
		// The mark must be one array parameter of UTC-truncated hours, and the
		// statement must skip the still-filling hour.
		if len(args) != 1 {
			return pgconn.CommandTag{}, fmt.Errorf("dirty hours exec args = %d, want 1", len(args))
		}
		hours, ok := args[0].([]time.Time)
		if !ok {
			return pgconn.CommandTag{}, fmt.Errorf("dirty hours arg is %T, want []time.Time", args[0])
		}
		t.dirtyHours = hours
		t.dirtyExecs++
		if !strings.Contains(q, "date_trunc('hour', now() at time zone 'UTC')") {
			return pgconn.CommandTag{}, errors.New("dirty hours statement must skip the current hour in UTC")
		}
		return pgconn.NewCommandTag("INSERT 0 1"), nil
	}
	return pgconn.CommandTag{}, errors.New("unexpected exec")
}
func (t *usageTxFake) Commit(context.Context) error { t.committed = true; return t.commitErr }
func (t *usageTxFake) Rollback(context.Context) error {
	if !t.committed {
		t.rolled = true
	}
	return nil
}

type usageRow struct {
	values []any
	err    error
}

func (r usageRow) Scan(dst ...any) error {
	if r.err != nil {
		return r.err
	}
	if len(dst) != len(r.values) {
		return errors.New("wrong scan destination count")
	}
	for i, v := range r.values {
		switch p := dst[i].(type) {
		case *bool:
			*p = v.(bool)
		case *[]byte:
			*p = v.([]byte)
		case *[]string:
			*p = v.([]string)
		default:
			return errors.New("unexpected scan destination")
		}
	}
	return nil
}

type usageRows struct {
	ids    []string
	index  int
	closed bool
}

func (r *usageRows) Close()                                       { r.closed = true }
func (r *usageRows) Err() error                                   { return nil }
func (r *usageRows) CommandTag() pgconn.CommandTag                { return pgconn.NewCommandTag("INSERT") }
func (r *usageRows) FieldDescriptions() []pgconn.FieldDescription { return nil }
func (r *usageRows) Next() bool                                   { return r.index < len(r.ids) }
func (r *usageRows) Scan(dst ...any) error {
	if len(dst) != 1 {
		return errors.New("unexpected scan")
	}
	*dst[0].(*string) = r.ids[r.index]
	r.index++
	return nil
}
func (r *usageRows) Values() ([]any, error) { return []any{r.ids[r.index]}, nil }
func (r *usageRows) RawValues() [][]byte    { return nil }
func (r *usageRows) Conn() *pgx.Conn        { return nil }
func (r *usageRows) TypeMap() *pgtype.Map   { return pgtype.NewMap() }

type usagePoolFake struct{ tx *usageTxFake }

func (p usagePoolFake) Begin(context.Context) (pgx.Tx, error) { return p.tx, nil }
func validUsageBatch() usage.Batch {
	input, cached, output, total, duration := int64(1), int64(0), int64(1), int64(2), 1
	model, version, instance, endpoint := "gpt-5", "0.2.0", "0193f0c2-7b1a-7c3e-9f00-000000000002", "/v1/chat/completions"
	return usage.Batch{Instance: instance, Events: []usage.Event{{
		EventID: "0193f0c2-7b1a-7c3e-9f00-000000000001", RequestID: "req", CoreVersion: &version,
		CoreInstance: &instance, Endpoint: &endpoint,
		RequestedModel: &model, Outcome: "success", AttemptCount: 1, InputTokens: &input, CachedInputTokens: &cached,
		TextInputTokens: &input, TextOutputTokens: &output, OutputTokens: &output, TotalTokens: &total, Duration: &duration,
	}}}
}

func TestUsageTransactionReturnsOnlyCommittedRows(t *testing.T) {
	tx := &usageTxFake{}
	inserter := NewUsageInserter(usagePoolFake{tx})
	result, err := inserter.IngestUsage(context.Background(), validUsageBatch())
	if err != nil || !tx.committed || tx.rolled || len(result.Inserted) != 1 || result.Duplicates != 0 {
		t.Fatalf("result=%+v err=%v", result, err)
	}
	if result.Inserted[0].Cost == nil || *result.Inserted[0].Cost != "0.000000" {
		t.Fatal("free model should be stored as zero cost")
	}
	if tx.dirtyExecs != 1 || len(tx.dirtyHours) != 1 {
		t.Fatalf("dirty marks = %d execs of %v, want one hour", tx.dirtyExecs, tx.dirtyHours)
	}
	if want := result.Inserted[0].Event.OccurredAt.UTC().Truncate(time.Hour); !tx.dirtyHours[0].Equal(want) {
		t.Fatalf("dirty hour = %s, want %s", tx.dirtyHours[0], want)
	}
	tx = &usageTxFake{existing: true}
	inserter = NewUsageInserter(usagePoolFake{tx})
	result, err = inserter.IngestUsage(context.Background(), validUsageBatch())
	if err != nil || len(result.Inserted) != 0 || result.Duplicates != 1 || !tx.committed {
		t.Fatalf("duplicate delivery result=%+v err=%v", result, err)
	}
	tx = &usageTxFake{commitErr: errors.New("commit failed")}
	inserter = NewUsageInserter(usagePoolFake{tx})
	result, err = inserter.IngestUsage(context.Background(), validUsageBatch())
	if err == nil || len(result.Inserted) != 0 || !tx.committed {
		t.Fatal("commit failure must not acknowledge inserted events")
	}
}

func TestUsageAcceptsKnownModelWithoutTokenCounts(t *testing.T) {
	for _, tc := range []struct {
		name   string
		mutate func(*usage.Event)
	}{
		{"missing input", func(e *usage.Event) { e.InputTokens = nil }},
		{"missing output", func(e *usage.Event) { e.OutputTokens = nil }},
		{"missing both", func(e *usage.Event) { e.InputTokens, e.OutputTokens = nil, nil }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			batch := validUsageBatch()
			tc.mutate(&batch.Events[0])
			tx := &usageTxFake{}
			result, err := NewUsageInserter(usagePoolFake{tx}).IngestUsage(context.Background(), batch)
			if err != nil || !tx.committed || tx.rolled || len(result.Inserted) != 1 || result.Duplicates != 0 {
				t.Fatalf("result=%+v err=%v", result, err)
			}
			if result.Inserted[0].Cost != nil {
				t.Fatalf("unknown token counts must keep cost unknown, got %q", *result.Inserted[0].Cost)
			}
		})
	}
}

func TestBootstrapExistingAdminUnchanged(t *testing.T) {
	tx := &fakeTx{row: countRow(1)}
	s := &Store{Pool: fakeDB{tx: tx}}
	if e := s.Bootstrap(context.Background(), "new-admin", "new-password"); e != nil {
		t.Fatal(e)
	}
	if !tx.commit {
		t.Fatal("bootstrap transaction not committed")
	}
	for _, q := range tx.queries {
		if strings.HasPrefix(q, "insert into admin_users") || strings.HasPrefix(q, "update admin_users") {
			t.Fatal("existing administrator overwritten")
		}
	}
}

func TestSetUpstreamEgressConflictRollsBack(t *testing.T) {
	tx := &fakeTx{}
	s := &Store{Pool: fakeDB{tx: tx}}
	allow := false
	checked := false
	conflicts, e := s.SetUpstreamEgress(context.Background(), &allow, Audit{Actor: "tester", Action: "settings.upstream_egress.update"}, func([]Upstream) ([]UpstreamEgressConflict, error) {
		checked = true
		return []UpstreamEgressConflict{{ID: "u1", Name: "LAN", Reason: "must use https"}}, nil
	})
	if e != nil || !checked || len(conflicts) != 1 || tx.commit || !tx.rollback {
		t.Fatalf("conflict transaction: err=%v checked=%v conflicts=%v commit=%v rollback=%v", e, checked, conflicts, tx.commit, tx.rollback)
	}
	for _, q := range tx.queries {
		if strings.Contains(q, "insert into system_state") || strings.Contains(q, "delete from system_state") || strings.Contains(q, "insert into audit_events") {
			t.Fatalf("conflict path wrote state: %v", tx.queries)
		}
	}
}

func TestSetUpstreamEgressResetDeletesOverride(t *testing.T) {
	tx := &fakeTx{}
	s := &Store{Pool: fakeDB{tx: tx}}
	if _, e := s.SetUpstreamEgress(context.Background(), nil, Audit{Actor: "tester", Action: "settings.upstream_egress.reset"}, nil); e != nil {
		t.Fatal(e)
	}
	if !tx.commit || len(tx.queries) != 3 || !strings.HasPrefix(tx.queries[1], "delete from system_state") || !strings.HasPrefix(tx.queries[2], "insert into audit_events") {
		t.Fatalf("reset transaction: %v", tx.queries)
	}
}

func TestSetUpstreamEgressValueUpserts(t *testing.T) {
	tx := &fakeTx{}
	s := &Store{Pool: fakeDB{tx: tx}}
	allow := false
	if _, e := s.SetUpstreamEgress(context.Background(), &allow, Audit{Actor: "tester", Action: "settings.upstream_egress.update"}, nil); e != nil {
		t.Fatal(e)
	}
	if !tx.commit || len(tx.queries) != 3 || !strings.HasPrefix(tx.queries[1], "insert into system_state") || !strings.HasPrefix(tx.queries[2], "insert into audit_events") {
		t.Fatalf("value transaction: %v", tx.queries)
	}
}

func TestSetUpstreamEgressNilCheckSkipsScan(t *testing.T) {
	tx := &fakeTx{}
	s := &Store{Pool: fakeDB{tx: tx}}
	allow := true
	if _, e := s.SetUpstreamEgress(context.Background(), &allow, Audit{Actor: "tester", Action: "settings.upstream_egress.update"}, nil); e != nil {
		t.Fatal(e)
	}
	for _, q := range tx.queries {
		if strings.Contains(q, "from upstreams where archived_at is null") {
			t.Fatalf("enable scanned upstreams: %v", tx.queries)
		}
	}
	if !tx.commit {
		t.Fatal("enable transaction not committed")
	}
}

func TestRestoreUpstreamRejectsStrictPolicy(t *testing.T) {
	tx := &fakeTx{}
	tx.rowFor = func(q string) pgx.Row {
		switch {
		case strings.Contains(q, "from system_state where key="):
			return boolRow(false)
		case strings.Contains(q, "from upstreams where id="):
			return archivedUpstreamRow{}
		default:
			// 其余读取（例如池成员）没有行可返回时必须是 ErrNoRows，而不是空 Row。
			return fakeRowErr{pgx.ErrNoRows}
		}
	}
	s := &Store{Pool: fakeDB{tx: tx}}
	_, e := s.RestoreUpstream(context.Background(), "id", nil, Audit{Actor: "tester", Action: "upstream.restore"}, false)
	var conflict *UpstreamEgressConflictError
	if !errors.As(e, &conflict) || conflict.Path != "base_url" || tx.commit || !tx.rollback {
		t.Fatalf("restore strict policy: err=%v commit=%v rollback=%v", e, tx.commit, tx.rollback)
	}
	for _, q := range tx.queries {
		if strings.Contains(q, "update upstreams set archived_at=null") || strings.Contains(q, "insert into audit_events") {
			t.Fatalf("restore conflict wrote state: %v", tx.queries)
		}
	}
}

func TestSaveUpstreamRejectsStrictPolicy(t *testing.T) {
	tx := &fakeTx{}
	tx.rowFor = func(q string) pgx.Row {
		if strings.Contains(q, "from system_state where key=") {
			return boolRow(false)
		}
		return nil
	}
	s := &Store{Pool: fakeDB{tx: tx}}
	_, e := s.SaveUpstream(context.Background(), Upstream{ID: "id", BaseURL: "http://192.168.1.20"}, false, Audit{Actor: "tester", Action: "upstream.update"}, false)
	var conflict *UpstreamEgressConflictError
	if !errors.As(e, &conflict) || conflict.Path != "base_url" || tx.commit || !tx.rollback {
		t.Fatalf("save strict policy: err=%v commit=%v rollback=%v", e, tx.commit, tx.rollback)
	}
	for _, q := range tx.queries {
		if strings.Contains(q, "update upstreams set") || strings.Contains(q, "insert into audit_events") {
			t.Fatalf("save conflict wrote state: %v", tx.queries)
		}
	}
}

func TestSaveUpstreamRejectsHostnameResolvingPrivate(t *testing.T) {
	old := lookupIPAddr
	lookupIPAddr = func(context.Context, string) ([]net.IPAddr, error) {
		return []net.IPAddr{{IP: net.ParseIP("10.0.0.5")}}, nil
	}
	defer func() { lookupIPAddr = old }()
	tx := &fakeTx{}
	tx.rowFor = func(q string) pgx.Row {
		if strings.Contains(q, "from system_state where key=") {
			return boolRow(false)
		}
		return nil
	}
	s := &Store{Pool: fakeDB{tx: tx}}
	_, e := s.SaveUpstream(context.Background(), Upstream{ID: "id", BaseURL: "https://internal.example"}, false, Audit{Actor: "tester", Action: "upstream.update"}, false)
	var conflict *UpstreamEgressConflictError
	if !errors.As(e, &conflict) || conflict.Reason != "resolves to a non-public address" || tx.commit || !tx.rollback {
		t.Fatalf("hostname strict policy: err=%v commit=%v rollback=%v", e, tx.commit, tx.rollback)
	}
}

func TestSaveUpstreamStoredOverrideBeatsDeploymentDefault(t *testing.T) {
	for _, tc := range []struct {
		name       string
		stored     bool
		defaultVal bool
		wantErr    bool
		wantCommit bool
	}{
		{name: "relaxed override under strict deployment", stored: true, defaultVal: false, wantCommit: true},
		{name: "strict override under relaxed deployment", stored: false, defaultVal: true, wantErr: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tx := &fakeTx{row: upstreamRow{}}
			tx.rowFor = func(q string) pgx.Row {
				if strings.Contains(q, "from system_state where key=") {
					return boolRow(tc.stored)
				}
				return nil
			}
			s := &Store{Pool: fakeDB{tx: tx}}
			_, e := s.SaveUpstream(context.Background(), Upstream{ID: "id", BaseURL: "http://192.168.1.20"}, false, Audit{Actor: "tester", Action: "upstream.update"}, tc.defaultVal)
			var conflict *UpstreamEgressConflictError
			if tc.wantErr {
				if !errors.As(e, &conflict) || tx.commit {
					t.Fatalf("want conflict: err=%v commit=%v", e, tx.commit)
				}
				return
			}
			if e != nil || !tx.commit || !tc.wantCommit {
				t.Fatalf("want commit: err=%v commit=%v", e, tx.commit)
			}
		})
	}
}

func TestFirstWholeHourRoundsUpIntegration(t *testing.T) {
	base := time.Date(2026, 3, 4, 5, 0, 0, 0, time.UTC)
	cases := []struct {
		name string
		at   time.Time
		want time.Time
	}{
		{"aligned stays put", base, base},
		{"minute past the hour", base.Add(time.Minute), base.Add(time.Hour)},
		{"last second of the hour", base.Add(59*time.Minute + 59*time.Second), base.Add(time.Hour)},
		// A non-UTC input is rounded in UTC, not in its own zone: 10:45 at
		// +05:30 is 05:15 UTC, so the boundary is 06:00 UTC rather than the
		// 05:00 UTC that rounding in the caller's zone would produce.
		{"non-UTC input", time.Date(2026, 3, 4, 10, 45, 0, 0, time.FixedZone("IST", 5*3600+1800)), base.Add(time.Hour)},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := firstWholeHour(c.at.UTC()); !got.Equal(c.want) {
				t.Fatalf("firstWholeHour(%s) = %s, want %s", c.at, got, c.want)
			}
		})
	}
}

// A single ingest batch can carry events from several hours, and every distinct
// hour has to be marked. Mapping only the first event would leave the other
// hours' late events unaggregated forever.
func TestRollupHoursOfMarksEveryDistinctHour(t *testing.T) {
	base := time.Date(2026, 5, 6, 7, 0, 0, 0, time.UTC)
	// Two events in the same hour must collapse to one mark, and the third
	// hour must still be present.
	got := rollupHoursOf([]time.Time{
		base.Add(5 * time.Minute),
		base.Add(40 * time.Minute),
		base.Add(3*time.Hour + 2*time.Minute),
	})
	want := []time.Time{base, base.Add(3 * time.Hour)}
	if len(got) != len(want) {
		t.Fatalf("hours = %v, want %v", got, want)
	}
	for i := range want {
		if !got[i].Equal(want[i]) {
			t.Fatalf("hours[%d] = %s, want %s", i, got[i], want[i])
		}
	}
}
