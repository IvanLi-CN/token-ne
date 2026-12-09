package store

import (
	"context"
	"os"
	"testing"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/usage"
	"github.com/google/uuid"
)

// A tier-preference usage event must survive the database check constraint on
// usage_events.affinity_source; the API and schema accepting the source is not
// enough if the applied migration still rejects it.
func TestUsageTierPreferenceIngestionIntegration(t *testing.T) {
	dsn := os.Getenv("TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("TEST_DATABASE_URL not set")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	repo, err := Open(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer repo.Close()

	instance := uuid.NewString()
	version := "tier-preference-" + uuid.NewString()[:8]
	versionID := uuid.NewString()
	if _, err = repo.Pool.Exec(ctx, `insert into core_versions(id,version,image_ref,protocol_version,config_schema_min,config_schema_max)
 values($1,$2,'image',1,1,2)`, versionID, version); err != nil {
		t.Fatal(err)
	}
	if _, err = repo.Pool.Exec(ctx, `insert into core_instances(id,version_id,container_name,address,state) values($1,$2,$3,$4,'running')`,
		instance, versionID, "tier-preference-test", "tier-preference-test:8080"); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		cleanup, done := context.WithTimeout(context.Background(), 10*time.Second)
		defer done()
		_, _ = repo.Pool.Exec(cleanup, `delete from usage_events where core_instance=$1::uuid`, instance)
		_, _ = repo.Pool.Exec(cleanup, `delete from core_instances where id=$1`, instance)
		_, _ = repo.Pool.Exec(cleanup, `delete from core_versions where id=$1`, versionID)
	})

	endpoint := "/v1/chat/completions"
	source := "tier_preference"
	event := usage.Event{
		EventID: uuid.NewString(), RequestID: uuid.NewString(), OccurredAt: time.Now().UTC().Truncate(time.Millisecond),
		CoreVersion: &version, CoreInstance: &instance, Endpoint: &endpoint,
		Outcome: "success", AttemptCount: 1, AffinitySource: &source,
	}
	result, err := repo.IngestUsage(ctx, usage.Batch{Instance: instance, Events: []usage.Event{event}})
	if err != nil {
		t.Fatalf("ingest tier_preference usage event: %v", err)
	}
	if len(result.Inserted) != 1 {
		t.Fatalf("inserted %d events, want 1 (%+v)", len(result.Inserted), result)
	}
	var stored *string
	if err := repo.Pool.QueryRow(ctx, `select affinity_source from usage_events where event_id=$1`, event.EventID).Scan(&stored); err != nil {
		t.Fatal(err)
	}
	if stored == nil || *stored != source {
		t.Fatalf("stored affinity_source = %v, want %s", stored, source)
	}
}
