package store

import (
	"context"
	"os"
	"testing"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/auth"
	"github.com/IvanLi-CN/token-ne/server/internal/usage"
	"github.com/google/uuid"
)

// The compression settings, the per-upstream overrides and every usage-event
// observation must survive the real schema. The round trip is the only proof
// that the migration columns, the insert payload and the request query agree.
func TestCompressionRoundTripIntegration(t *testing.T) {
	dsn := os.Getenv("TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("TEST_DATABASE_URL not set")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	repo, err := Open(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(repo.Close)

	keys := []string{requestCompressionAlgorithmKey, requestCompressionLevelKey}
	var existing []string
	if err = repo.Pool.QueryRow(ctx, `select coalesce(array_agg(key),'{}') from system_state where key = any($1::text[])`, keys).Scan(&existing); err != nil {
		t.Fatal(err)
	}
	original, err := repo.RequestCompressionDefaults(ctx)
	if err != nil {
		t.Fatal(err)
	}
	streamBefore, streamErr := repo.StreamUsageInjection(ctx)
	hadStream := streamErr == nil
	streamEnabled := true
	if hadStream {
		streamEnabled = streamBefore
	}
	upstreamID, versionID, instance := uuid.NewString(), uuid.NewString(), uuid.NewString()
	t.Cleanup(func() {
		cleanup, done := context.WithTimeout(context.Background(), 30*time.Second)
		defer done()
		_, _ = repo.Pool.Exec(cleanup, `delete from system_state where key = any($1::text[]) and not (key = any($2::text[]))`, keys, existing)
		for _, key := range existing {
			value := original.Algorithm
			if key == requestCompressionLevelKey {
				value = original.Level
			}
			_, _ = repo.Pool.Exec(cleanup, `update system_state set value=to_jsonb($2::text),updated_at=now() where key=$1`, key, value)
		}
		if hadStream {
			_, _ = repo.Pool.Exec(cleanup, `update system_state set value=to_jsonb($2::boolean),updated_at=now() where key=$1`, streamUsageInjectionKey, streamEnabled)
		} else {
			_, _ = repo.Pool.Exec(cleanup, `delete from system_state where key=$1`, streamUsageInjectionKey)
		}
		_, _ = repo.Pool.Exec(cleanup, `delete from usage_events where core_instance=$1`, instance)
		_, _ = repo.Pool.Exec(cleanup, `delete from core_instances where id=$1`, instance)
		_, _ = repo.Pool.Exec(cleanup, `delete from core_versions where id=$1`, versionID)
		_, _ = repo.Pool.Exec(cleanup, `delete from upstreams where id=$1`, upstreamID)
	})

	// The production writer persists both settings groups atomically and only
	// patches supplied compression fields.
	want := RequestCompressionDefaults{Algorithm: RequestCompressionZstd, Level: RequestCompressionBest}
	if err = repo.SetDataPlaneSettings(ctx, streamEnabled, &want.Algorithm, &want.Level, nil, nil, Audit{Actor: "test", Action: "settings.data_plane.update", TargetType: "settings"}); err != nil {
		t.Fatal(err)
	}
	if got, _ := repo.RequestCompressionDefaults(ctx); got != want {
		t.Fatalf("defaults = %+v, want %+v", got, want)
	}
	deflate := RequestCompressionDeflate
	if err = repo.SetDataPlaneSettings(ctx, streamEnabled, &deflate, nil, nil, nil, Audit{Actor: "test", Action: "settings.data_plane.update", TargetType: "settings"}); err != nil {
		t.Fatal(err)
	}
	if got, _ := repo.RequestCompressionDefaults(ctx); got.Algorithm != RequestCompressionDeflate || got.Level != want.Level {
		t.Fatalf("partial settings write = %+v", got)
	}

	// A NULL override means inherit; a set override survives CRUD.
	algorithm := RequestCompressionGzip
	ciphertext, nonce, err := auth.Encrypt(make([]byte, 32), "sk-compression")
	if err != nil {
		t.Fatal(err)
	}
	upstream := Upstream{ID: upstreamID, Name: "compression-" + uuid.NewString()[:8], Kind: "api_key",
		BaseURL: "https://api.example.com", AuthStyle: "bearer", Hint: "sk-compression", Ciphertext: ciphertext, Nonce: nonce,
		Enabled: true, Connect: 10000, FirstByte: 90000, Idle: 300000}
	if _, err = repo.SaveUpstream(ctx, upstream, true, Audit{Actor: "test", Action: "upstream.create", TargetType: "upstream"}, true); err != nil {
		t.Fatal(err)
	}
	if stored, _ := repo.Upstream(ctx, upstreamID); stored.RequestCompressionAlgorithm != nil {
		t.Fatalf("null overrides stored as values: %+v", stored)
	}
	upstream.RequestCompressionAlgorithm = &algorithm
	if _, err = repo.SaveUpstream(ctx, upstream, false, Audit{Actor: "test", Action: "upstream.update", TargetType: "upstream"}, true); err != nil {
		t.Fatal(err)
	}
	if stored, _ := repo.Upstream(ctx, upstreamID); stored.RequestCompressionAlgorithm == nil || *stored.RequestCompressionAlgorithm != algorithm {
		t.Fatalf("overrides did not round trip: %+v", stored)
	}

	if _, err = repo.Pool.Exec(ctx, `insert into core_versions(id,version,image_ref,protocol_version,config_schema_min,config_schema_max)
 values($1,$2,'image',1,1,2)`, versionID, "compression-"+uuid.NewString()[:8]); err != nil {
		t.Fatal(err)
	}
	if _, err = repo.Pool.Exec(ctx, `insert into core_instances(id,version_id,container_name,address,state) values($1,$2,$3,$4,'running')`,
		instance, versionID, "compression-test", "compression-test:8080"); err != nil {
		t.Fatal(err)
	}

	read, decoded, written := int64(120), int64(80), int64(96)
	requestEncoding, responseUpstream := "gzip", "deflate"
	algorithmValue, requestMode, levelValue, responseMode := "zstd", "recompressed", "fast", "decoded"
	rewritten := true
	requestID := uuid.NewString()
	now := time.Now().UTC().Truncate(time.Millisecond)
	batch := usage.Batch{Instance: instance, Events: []usage.Event{{
		EventID: uuid.NewString(), RequestID: requestID, OccurredAt: now, Outcome: "success", AttemptCount: 1,
		CoreInstance: &instance,
		UpstreamID:   &upstreamID,
		RequestBytes: &read, ResponseBytes: &read,
		RequestBytesDownstream: &read, RequestBytesDecoded: &decoded, RequestBytesUpstream: &written,
		RequestContentEncodingDownstream: &requestEncoding, RequestContentEncodingUpstream: &requestEncoding,
		RequestCompressionAlgorithm: &algorithmValue, RequestCompressionMode: &requestMode, RequestCompressionLevel: &levelValue,
		RequestBodyRewritten:  &rewritten,
		ResponseBytesUpstream: &written, ResponseBytesDecoded: &decoded, ResponseBytesDownstream: &read,
		ResponseContentEncodingUpstream: &responseUpstream, ResponseContentEncodingDownstream: &requestEncoding,
		ResponseCompressionMode: &responseMode,
	}}}
	if result, ingestErr := repo.IngestUsage(ctx, batch); ingestErr != nil || len(result.Inserted) != 1 {
		t.Fatalf("ingest: %+v %v", result, ingestErr)
	}

	detail, err := repo.UsageRequest(ctx, requestID)
	if err != nil {
		t.Fatal(err)
	}
	for name, tc := range map[string]struct {
		got  *int64
		want int64
	}{
		"request_bytes_downstream":  {detail.RequestBytesDownstream, read},
		"request_bytes_decoded":     {detail.RequestBytesDecoded, decoded},
		"request_bytes_upstream":    {detail.RequestBytesUpstream, written},
		"response_bytes_upstream":   {detail.ResponseBytesUpstream, written},
		"response_bytes_decoded":    {detail.ResponseBytesDecoded, decoded},
		"response_bytes_downstream": {detail.ResponseBytesDownstream, read},
	} {
		if tc.got == nil || *tc.got != tc.want {
			t.Fatalf("%s = %v, want %d", name, tc.got, tc.want)
		}
	}
	if detail.RequestBytes == nil || *detail.RequestBytes != read || detail.ResponseBytes == nil || *detail.ResponseBytes != read {
		t.Fatalf("aliases changed: %v/%v", detail.RequestBytes, detail.ResponseBytes)
	}
	for name, tc := range map[string]struct {
		got  *string
		want string
	}{
		"request_content_encoding_downstream":  {detail.RequestContentEncodingDownstream, requestEncoding},
		"request_content_encoding_upstream":    {detail.RequestContentEncodingUpstream, requestEncoding},
		"request_compression_algorithm":        {detail.RequestCompressionAlgorithm, algorithmValue},
		"request_compression_mode":             {detail.RequestCompressionMode, requestMode},
		"request_compression_level":            {detail.RequestCompressionLevel, levelValue},
		"response_content_encoding_upstream":   {detail.ResponseContentEncodingUpstream, responseUpstream},
		"response_content_encoding_downstream": {detail.ResponseContentEncodingDownstream, requestEncoding},
		"response_compression_mode":            {detail.ResponseCompressionMode, responseMode},
	} {
		if tc.got == nil || *tc.got != tc.want {
			t.Fatalf("%s = %v, want %q", name, tc.got, tc.want)
		}
	}
	if detail.RequestBodyRewritten == nil || !*detail.RequestBodyRewritten {
		t.Fatalf("request_body_rewritten = %v", detail.RequestBodyRewritten)
	}
	if list, listErr := repo.UsageRequests(ctx, RequestFilter{UsageRange: UsageRange{From: now.Add(-time.Minute), To: now.Add(time.Minute)}, Upstreams: []string{upstreamID}, Limit: 10}); listErr != nil {
		t.Fatal(listErr)
	} else if len(list) != 1 || list[0].RequestBytesDownstream == nil || *list[0].RequestBytesDownstream != read ||
		list[0].ResponseCompressionMode == nil || *list[0].ResponseCompressionMode != responseMode {
		t.Fatalf("request list lost compression fields: %+v", list)
	}
}
