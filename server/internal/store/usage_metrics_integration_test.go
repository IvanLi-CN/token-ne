package store

import (
	"context"
	"os"
	"testing"
	"time"

	"github.com/google/uuid"
)

// The metrics scrape reads attachment and throughput out of the stored
// heartbeat JSON. PostgreSQL casts decide whether a core that omits a field
// still yields a usable row, so the query runs against the real schema.
func TestUsageMetricCoresIntegration(t *testing.T) {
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

	version := "9.9." + uuid.NewString()[:8]
	versionID := uuid.NewString()
	instance := uuid.NewString()
	if _, err := repo.Pool.Exec(ctx, `insert into core_versions(id,version,image_ref,protocol_version,config_schema_min,config_schema_max)
 values($1,$2,$3,1,2,2)`, versionID, version, "ghcr.io/example/core:"+version); err != nil {
		t.Fatal(err)
	}
	if _, err := repo.Pool.Exec(ctx, `insert into core_instances(id,version_id,container_name,address,weight,state,control_status)
 values($1,$2,$3,$3||':8080',100,'running','{"spool":{"attached":false},"requests_total":42}'::jsonb)`, instance, versionID, "core-"+instance[:8]); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		cleanup, stop := context.WithTimeout(context.Background(), 10*time.Second)
		defer stop()
		_, _ = repo.Pool.Exec(cleanup, `delete from core_instances where id=$1`, instance)
		_, _ = repo.Pool.Exec(cleanup, `delete from core_versions where id=$1`, versionID)
	})

	cores, err := repo.UsageMetricCores(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for _, core := range cores {
		if core.Instance != instance {
			continue
		}
		if core.SpoolAttached == nil || *core.SpoolAttached {
			t.Fatalf("spool attachment = %v, want false", core.SpoolAttached)
		}
		if core.RequestsTotal == nil || *core.RequestsTotal != 42 {
			t.Fatalf("requests_total = %v, want 42", core.RequestsTotal)
		}
		return
	}
	t.Fatalf("instance %s missing from metrics query", instance)
}
