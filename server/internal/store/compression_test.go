package store

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
)

// The terminal attempt's compression facts must reach the insert payload under
// their migration column names; request_bytes/response_bytes stay the aliases.
func TestUsageInsertCarriesCompressionFields(t *testing.T) {
	batch := validUsageBatch()
	read, decoded, written := int64(120), int64(80), int64(96)
	encoding := "gzip"
	algorithm, mode, level := "gzip", "recompressed", "fast"
	responseMode := "decoded"
	rewritten := true
	event := &batch.Events[0]
	event.RequestBytes = &read
	event.ResponseBytes = &read
	event.RequestBytesDownstream = &read
	event.RequestBytesDecoded = &decoded
	event.RequestBytesUpstream = &written
	event.RequestContentEncodingDownstream = &encoding
	event.RequestContentEncodingUpstream = &encoding
	event.RequestCompressionAlgorithm = &algorithm
	event.RequestCompressionMode = &mode
	event.RequestCompressionLevel = &level
	event.RequestBodyRewritten = &rewritten
	event.ResponseBytesUpstream = &written
	event.ResponseBytesDecoded = &decoded
	event.ResponseBytesDownstream = &read
	event.ResponseContentEncodingUpstream = &encoding
	event.ResponseContentEncodingDownstream = &encoding
	event.ResponseCompressionMode = &responseMode

	tx := &usageTxFake{}
	if _, err := NewUsageInserter(usagePoolFake{tx}).IngestUsage(context.Background(), batch); err != nil {
		t.Fatal(err)
	}
	var rows []map[string]any
	if err := json.Unmarshal(tx.lastInsert, &rows); err != nil || len(rows) != 1 {
		t.Fatalf("insert payload: %v %s", err, tx.lastInsert)
	}
	row := rows[0]
	for name, want := range map[string]any{
		"request_bytes_downstream":             float64(read),
		"request_bytes_decoded":                float64(decoded),
		"request_bytes_upstream":               float64(written),
		"request_content_encoding_downstream":  encoding,
		"request_content_encoding_upstream":    encoding,
		"request_compression_algorithm":        algorithm,
		"request_compression_mode":             mode,
		"request_compression_level":            level,
		"request_body_rewritten":               rewritten,
		"response_bytes_upstream":              float64(written),
		"response_bytes_decoded":               float64(decoded),
		"response_bytes_downstream":            float64(read),
		"response_content_encoding_upstream":   encoding,
		"response_content_encoding_downstream": encoding,
		"response_compression_mode":            responseMode,
	} {
		if row[name] != want {
			t.Fatalf("%s = %v, want %v", name, row[name], want)
		}
	}
	for _, name := range []string{
		"request_bytes_downstream", "request_bytes_decoded", "request_bytes_upstream",
		"request_content_encoding_downstream", "request_content_encoding_upstream",
		"request_compression_algorithm", "request_compression_mode", "request_compression_level",
		"request_body_rewritten", "response_bytes_upstream", "response_bytes_decoded",
		"response_bytes_downstream", "response_content_encoding_upstream",
		"response_content_encoding_downstream", "response_compression_mode",
	} {
		if !strings.Contains(usageInsert, name) {
			t.Fatalf("insert statement must persist %s", name)
		}
	}
}

// The effective policy is stored in system_state like the existing switch. Both
// rows and the audit commit together.
func TestRequestCompressionDefaultsStorage(t *testing.T) {
	tx := &fakeTx{}
	s := &Store{Pool: fakeDB{tx: tx}}
	want := RequestCompressionDefaults{Algorithm: RequestCompressionZstd, Level: RequestCompressionBest}
	if err := s.SetRequestCompressionDefaults(context.Background(), want, Audit{}); err != nil {
		t.Fatal(err)
	}
	if !tx.commit {
		t.Fatal("settings write did not commit")
	}
	sql := strings.Join(tx.queries, "\n")
	values := make([]string, 0, len(tx.args))
	for _, arg := range tx.args {
		if value, ok := arg.(string); ok {
			values = append(values, value)
		}
	}
	persisted := strings.Join(values, "\n")
	for _, want := range []string{requestCompressionAlgorithmKey, requestCompressionLevelKey, RequestCompressionZstd, RequestCompressionBest} {
		if !strings.Contains(persisted, want) {
			t.Fatalf("settings key or value %q not persisted: %v", want, tx.args)
		}
	}
	if !strings.Contains(sql, "insert into audit_events") {
		t.Fatalf("settings change not audited: %s", sql)
	}

	for _, invalid := range []RequestCompressionDefaults{
		{Algorithm: "lz4", Level: RequestCompressionBalanced},
		{Algorithm: RequestCompressionGzip, Level: "max"},
	} {
		bad := &fakeTx{}
		err := (&Store{Pool: fakeDB{tx: bad}}).SetRequestCompressionDefaults(context.Background(), invalid, Audit{})
		var field *FieldError
		if !errors.As(err, &field) || len(bad.queries) != 0 {
			t.Fatalf("invalid defaults %+v: err=%v queries=%v", invalid, err, bad.queries)
		}
	}
}

// Absent rows fall back to the contract defaults; stored rows win and an
// unknown stored value is refused instead of being published.
func TestRequestCompressionDefaultsRead(t *testing.T) {
	for _, tc := range []struct {
		name    string
		rows    [][]any
		want    RequestCompressionDefaults
		wantErr bool
	}{
		{name: "unset", want: DefaultRequestCompressionDefaults()},
		{
			name: "stored",
			rows: [][]any{{"default_request_compression_algorithm", "deflate"}, {"default_request_compression_level", "fast"}},
			want: RequestCompressionDefaults{Algorithm: RequestCompressionDeflate, Level: RequestCompressionFast},
		},
		{name: "invalid stored", rows: [][]any{{"default_request_compression_algorithm", "lz4"}}, wantErr: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tx := compressionQueryTx{rows: &settingsRows{data: tc.rows}}
			got, err := RequestCompressionDefaultsInTx(context.Background(), tx)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("invalid stored value accepted: %+v", got)
				}
				return
			}
			if err != nil || got != tc.want {
				t.Fatalf("defaults = %+v err=%v, want %+v", got, err, tc.want)
			}
		})
	}
}

// A NULL upstream override must scan as nil (inherit), not as an empty string
// that the resolver would treat as an unknown algorithm.
func TestUpstreamScanKeepsNullCompressionOverrides(t *testing.T) {
	u, err := scanUpstream(compressionUpstreamRow{algorithm: nil})
	if err != nil {
		t.Fatal(err)
	}
	if u.RequestCompressionAlgorithm != nil {
		t.Fatalf("null override scanned as %v", u.RequestCompressionAlgorithm)
	}
	algorithm := "gzip"
	u, err = scanUpstream(compressionUpstreamRow{algorithm: &algorithm})
	if err != nil {
		t.Fatal(err)
	}
	if u.RequestCompressionAlgorithm == nil || *u.RequestCompressionAlgorithm != "gzip" {
		t.Fatalf("override scanned as %v", u.RequestCompressionAlgorithm)
	}
}

type compressionUpstreamRow struct {
	algorithm *string
}

func (r compressionUpstreamRow) Scan(dst ...any) error {
	if len(dst) != 25 {
		return errors.New("wrong scan destination count")
	}
	now := time.Now()
	values := []any{
		"0193f0c2-7b1a-7c3e-9f00-000000000010", "name", "api_key", "https://example.com", "bearer", "1234", true, "standard",
		10000, 90000, 300000, 1, now, now, []byte{1}, []byte{2}, nil, r.algorithm, nil, nil, nil, `{"type":"manual"}`, nil, nil, nil,
	}
	for i, v := range values {
		if v == nil {
			continue
		}
		switch p := dst[i].(type) {
		case *string:
			*p = v.(string)
		case **string:
			*p = v.(*string)
		case *bool:
			*p = v.(bool)
		case *int:
			*p = v.(int)
		case *time.Time:
			*p = v.(time.Time)
		case *[]byte:
			*p = v.([]byte)
		default:
			return errors.New("unexpected scan destination")
		}
	}
	return nil
}

type compressionQueryTx struct {
	pgx.Tx
	rows pgx.Rows
}

func (t compressionQueryTx) Query(context.Context, string, ...any) (pgx.Rows, error) {
	return t.rows, nil
}

type settingsRows struct {
	data  [][]any
	index int
}

func (r *settingsRows) Close()                                       {}
func (r *settingsRows) Err() error                                   { return nil }
func (r *settingsRows) CommandTag() pgconn.CommandTag                { return pgconn.CommandTag{} }
func (r *settingsRows) FieldDescriptions() []pgconn.FieldDescription { return nil }
func (r *settingsRows) Next() bool                                   { r.index++; return r.index <= len(r.data) }
func (r *settingsRows) Values() ([]any, error)                       { return r.data[r.index-1], nil }
func (r *settingsRows) RawValues() [][]byte                          { return nil }
func (r *settingsRows) Conn() *pgx.Conn                              { return nil }
func (r *settingsRows) TypeMap() *pgtype.Map                         { return pgtype.NewMap() }
func (r *settingsRows) Scan(dst ...any) error {
	values := r.data[r.index-1]
	if len(dst) != len(values) {
		return errors.New("wrong scan destination count")
	}
	for i, v := range values {
		*dst[i].(*string) = v.(string)
	}
	return nil
}

func TestSetDataPlaneSettingsWritesOnlySuppliedCompressionFields(t *testing.T) {
	level := RequestCompressionFast
	tx := &fakeTx{}
	if err := (&Store{Pool: fakeDB{tx: tx}}).SetDataPlaneSettings(context.Background(), false, nil, &level, nil, nil, Audit{}); err != nil {
		t.Fatal(err)
	}
	if !tx.commit {
		t.Fatal("data-plane settings did not commit")
	}
	values := make([]string, 0, len(tx.args))
	for _, arg := range tx.args {
		if value, ok := arg.(string); ok {
			values = append(values, value)
		}
	}
	persisted := strings.Join(values, "\n")
	for _, want := range []string{streamUsageInjectionKey, requestCompressionLevelKey, RequestCompressionFast} {
		if !strings.Contains(persisted, want) {
			t.Fatalf("settings value %q not persisted: %v", want, tx.args)
		}
	}
	if strings.Contains(persisted, requestCompressionAlgorithmKey) {
		t.Fatalf("unsupplied algorithm field was written: %v", tx.args)
	}

	bad := &fakeTx{}
	err := (&Store{Pool: fakeDB{tx: bad}}).SetDataPlaneSettings(context.Background(), true, nil, ptr("max"), nil, nil, Audit{})
	var field *FieldError
	if !errors.As(err, &field) || len(bad.queries) != 0 {
		t.Fatalf("invalid level: err=%v queries=%v", err, bad.queries)
	}
}

func ptr[T any](value T) *T { return &value }

func TestAffinityPreferencesDefaultsAndValidation(t *testing.T) {
	if got := DefaultAffinityPreferences(); got.LastResortMaxContextTokens != 100_000 || got.StandardMaxContextTokens != 50_000 {
		t.Fatalf("defaults = %+v", got)
	}
	for _, value := range []int64{MinAffinityContextTokens, MaxAffinityContextTokens} {
		if !ValidAffinityContextTokens(value) {
			t.Fatalf("%d must be valid", value)
		}
	}
	for _, value := range []int64{MinAffinityContextTokens - 1, MaxAffinityContextTokens + 1} {
		if ValidAffinityContextTokens(value) {
			t.Fatalf("%d must be rejected", value)
		}
	}
}

func TestSetDataPlaneSettingsPersistsAffinityThresholds(t *testing.T) {
	last, standard := int64(120_000), int64(60_000)
	tx := &fakeTx{}
	if err := (&Store{Pool: fakeDB{tx: tx}}).SetDataPlaneSettings(context.Background(), true, nil, nil, &last, &standard, Audit{}); err != nil {
		t.Fatal(err)
	}
	values := make([]string, 0, len(tx.args))
	for _, arg := range tx.args {
		if value, ok := arg.(string); ok {
			values = append(values, value)
		}
	}
	persisted := strings.Join(values, "\n")
	for _, want := range []string{affinityLastResortMaxContextTokensKey, affinityStandardMaxContextTokensKey} {
		if !strings.Contains(persisted, want) {
			t.Fatalf("settings key %q not persisted: %v", want, tx.args)
		}
	}

	bad := &fakeTx{}
	err := (&Store{Pool: fakeDB{tx: bad}}).SetDataPlaneSettings(context.Background(), true, nil, nil, ptr(int64(9_999)), nil, Audit{})
	var field *FieldError
	if !errors.As(err, &field) || field.Path != "affinity_last_resort_max_context_tokens" || len(bad.queries) != 0 {
		t.Fatalf("invalid threshold: err=%v queries=%v", err, bad.queries)
	}
}
