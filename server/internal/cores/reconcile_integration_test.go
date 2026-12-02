package cores

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"
)

// Reconcile starts a managed core only after the instance row is committed, so
// the core's first config pull can see its own row. The hook observes the row
// through a different pool connection while Start runs.
func TestReconcileCommitsTheInstanceRowBeforeStart(t *testing.T) {
	r, docker := pruneIntegrationRuntime(t)
	r.Caddy = &fakeTraffic{}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	version := "9.9." + uuid.NewString()[:6]
	versionID := uuid.NewString()
	instance := uuid.NewString()
	deployment := uuid.NewString()
	name := "token-ne-core-9-9-9-" + uuid.NewString()[:8] + "-1"
	if _, err := r.database().Exec(ctx, `insert into core_versions(id,version,image_ref,protocol_version,config_schema_min,config_schema_max)
 values($1,$2,$3,1,2,2)`, versionID, version, "ghcr.io/example/core:"+version); err != nil {
		t.Fatal(err)
	}
	if _, err := r.database().Exec(ctx, `insert into core_deployments(id,to_version_id,state) values($1,$2,'completed')`, deployment, versionID); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		cleanup, stop := context.WithTimeout(context.Background(), 10*time.Second)
		defer stop()
		_, _ = r.database().Exec(cleanup, `delete from core_instances where deployment_id=$1`, deployment)
		_, _ = r.database().Exec(cleanup, `delete from core_deployments where id=$1`, deployment)
		_, _ = r.database().Exec(cleanup, `delete from core_versions where id=$1`, versionID)
	})
	docker.containers = []Container{{
		ID: "container-" + instance, Name: "/" + name, Names: []string{"/" + name},
		Image: "ghcr.io/example/core:" + version,
		Labels: map[string]string{
			RoleLabel: "core", VersionLabel: version, InstanceLabel: instance, DeploymentLabel: deployment,
			"com.docker.compose.project": "test",
		},
		Status: "exited",
	}}
	visible := false
	docker.onStart = func(string) {
		var count int
		lookup, stop := context.WithTimeout(context.Background(), 5*time.Second)
		defer stop()
		if err := r.DB.Pool.QueryRow(lookup, `select count(*) from core_instances where id=$1`, instance).Scan(&count); err != nil {
			t.Errorf("instance row lookup during start: %v", err)
			return
		}
		visible = count == 1
	}
	if err := r.Reconcile(ctx); err != nil {
		t.Fatal(err)
	}
	if docker.starts != 1 {
		t.Fatalf("starts = %d, want 1", docker.starts)
	}
	if !visible {
		t.Fatal("instance row was not visible before the container started")
	}
}
