package cores

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

func (r *Runtime) Reconcile(ctx context.Context) error {
	// Lock order is deployMu, then r.mu, then lifecycle. Drain/advance hold
	// deployMu while calling ApplyTraffic, which takes r.mu; reconcile must
	// not take deployMu after r.mu or the two paths deadlock.
	r.deployMu.Lock()
	defer r.deployMu.Unlock()
	r.mu.Lock()
	defer r.mu.Unlock()
	if err := r.reconcile(ctx); err != nil {
		return err
	}
	return r.applyTraffic(ctx, false)
}

func (r *Runtime) reconcile(ctx context.Context) error {
	r.lifecycle.Lock()
	defer r.lifecycle.Unlock()
	if e := r.discoverProject(ctx); e != nil {
		return e
	}
	tx, e := r.database().Begin(ctx)
	if e != nil {
		return e
	}
	defer tx.Rollback(ctx)
	if _, e = tx.Exec(ctx, `select pg_advisory_xact_lock(4927816043)`); e != nil {
		return e
	}
	byInstance, e := r.listOwnedContainers(ctx)
	if e != nil {
		return e
	}
	// Containers are started only after the instance rows are committed, so a
	// core's first config pull always sees its own row.
	starts := make([]string, 0, len(byInstance))
	existingRows, e := r.loadInstanceRows(ctx, tx)
	if e != nil {
		return e
	}
	legacyRetirements := []legacyRetirement{}
	for _, row := range existingRows {
		c, exists := byInstance[row.id]
		if !exists {
			if e = r.reconcileMissingContainer(ctx, tx, row, &starts); e != nil {
				return e
			}
			continue
		}
		delete(byInstance, row.id)
		if e = r.reconcileTrackedContainer(ctx, tx, row, c, &starts, &legacyRetirements); e != nil {
			return e
		}
	}
	if e = r.adoptUntrackedContainers(ctx, tx, byInstance, &starts); e != nil {
		return e
	}
	if e = tx.Commit(ctx); e != nil {
		return e
	}
	for _, id := range starts {
		if e = r.Docker.Start(ctx, id); e != nil {
			return e
		}
	}
	var retirementErrs []error
	for _, retirement := range legacyRetirements {
		if e := r.retireLegacyCore(ctx, retirement); e != nil {
			retirementErrs = append(retirementErrs, e)
		}
	}
	return errors.Join(retirementErrs...)
}

// discoverProject resolves the Compose project this runtime owns by reading its
// own container labels. Ownership is cached on the Runtime afterwards.
func (r *Runtime) discoverProject(ctx context.Context) error {
	if r.Project != "" {
		return nil
	}
	hostname, e := os.Hostname()
	if e != nil {
		return e
	}
	self, e := r.Docker.Inspect(ctx, hostname)
	if e != nil {
		return e
	}
	r.Project = self.Labels["com.docker.compose.project"]
	if r.Project == "" {
		return errors.New("Compose project ownership could not be discovered")
	}
	return nil
}

// listOwnedContainers indexes this project's core containers by instance id and
// rejects duplicate or malformed instance labels.
func (r *Runtime) listOwnedContainers(ctx context.Context) (map[string]Container, error) {
	containers, e := r.Docker.List(ctx)
	if e != nil {
		return nil, e
	}
	byInstance := map[string]Container{}
	for _, c := range containers {
		if c.Labels[RoleLabel] != "core" || c.Labels["com.docker.compose.project"] != r.Project {
			continue
		}
		id := c.Labels[InstanceLabel]
		if !UUID(id, false) || byInstance[id].ID != "" {
			return nil, ErrConflict
		}
		byInstance[id] = c
	}
	return byInstance, nil
}

// reconcileInstance is one locked core_instances row joined with its version.
type reconcileInstance struct {
	id, versionID, version, name, state string
	containerID                         *string
	weight                              int
	deploymentID                        *string
	blocked                             bool
}

// loadInstanceRows snapshots every instance row under row locks so the rest of
// the pass reconciles against one consistent view.
func (r *Runtime) loadInstanceRows(ctx context.Context, tx pgx.Tx) ([]reconcileInstance, error) {
	rows, e := tx.Query(ctx, `select i.id::text,i.version_id::text,v.version,i.container_id,i.container_name,i.state,i.weight,i.deployment_id::text,i.cleanup_blocked_at is not null from core_instances i join core_versions v on v.id=i.version_id for update of i`)
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	existingRows := []reconcileInstance{}
	for rows.Next() {
		var v reconcileInstance
		if e = rows.Scan(&v.id, &v.versionID, &v.version, &v.containerID, &v.name, &v.state, &v.weight, &v.deploymentID, &v.blocked); e != nil {
			return nil, e
		}
		existingRows = append(existingRows, v)
	}
	if e = rows.Err(); e != nil {
		return nil, e
	}
	return existingRows, nil
}

// reconcileMissingContainer handles a row whose container is gone: a legacy
// Compose core simply retires, while a managed instance is recreated from its
// recorded image so it can pull config again.
func (r *Runtime) reconcileMissingContainer(ctx context.Context, tx pgx.Tx, row reconcileInstance, starts *[]string) error {
	id, version, state := row.id, row.version, row.state
	if row.deploymentID == nil {
		if row.weight > 0 {
			return fmt.Errorf("%w: missing legacy Compose core %s still carries traffic", ErrConflict, row.name)
		}
		if state != "stopped" && state != "pruned" && state != "pruning" {
			if _, e := tx.Exec(ctx, `update core_instances set state='stopped',weight=0,lifecycle_error='legacy Compose core retired',updated_at=now() where id=$1`, id); e != nil {
				return e
			}
		}
		return nil
	}
	if state == "failed" || state == "stopped" || state == "pruned" || state == "pruning" {
		return nil
	}
	var image string
	var digest *string
	if e := tx.QueryRow(ctx, `select image_ref,image_digest from core_versions where id=$1`, row.versionID).Scan(&image, &digest); e != nil {
		return e
	}
	// Prefer the recorded image. Fall back to the
	// configured repository for legacy rows without a valid ref.
	if ref, parseErr := ParseImageReference(image); parseErr == nil {
		if digest != nil && ref.Digest == "" {
			image = ref.WithDigest(*digest).String()
		}
	} else {
		var e error
		image, e = VersionImageRef(r.CoreImage, version, digest)
		if e != nil {
			return e
		}
	}
	if _, e := tx.Exec(ctx, `update core_instances set state='pending',config_revision_applied=null,last_controlled_at=null,lifecycle_error='reload Caddy DNS' where id=$1`, id); e != nil {
		return e
	}
	spec := ContainerSpec{Instance: id, Version: version, Deployment: *row.deploymentID, Name: row.name, Image: image, Project: r.Project, Networks: r.Networks, StateHostDir: r.StateHostDir, ControlURL: r.CoreURL, Token: r.Token, SigningKey: r.SigningKey, SignatureMode: r.SignatureMode, CacheKey: r.CacheKey, AllowPrivateUpstreams: r.AllowPrivateUpstreams}
	if e := r.Docker.EnsureStateDir(ctx, spec.StateHostDir, spec.Instance); e != nil {
		return e
	}
	replacement, e := r.Docker.Create(ctx, spec)
	if e != nil {
		return e
	}
	*starts = append(*starts, replacement.ID)
	if _, e = tx.Exec(ctx, `update core_instances set container_id=$2,state='pending',lifecycle_error='reload Caddy DNS' where id=$1`, id, replacement.ID); e != nil {
		return e
	}
	return nil
}

// reconcileTrackedContainer handles a row whose container is present: legacy
// cores retire, and managed instances synchronize container identity, restart
// decisions and their observed status back onto the row.
func (r *Runtime) reconcileTrackedContainer(ctx context.Context, tx pgx.Tx, row reconcileInstance, c Container, starts *[]string, retirements *[]legacyRetirement) error {
	id, version, name, state, containerID := row.id, row.version, row.name, row.state, row.containerID
	if row.deploymentID == nil {
		if row.weight > 0 {
			slog.Warn("legacy Compose core retirement deferred because traffic weight is nonzero", "instance", id, "container", c.Name, "weight", row.weight)
			return nil
		}
		if c.State == "running" {
			// Verify and stop after this pass commits: an unrelated reconcile
			// failure must not roll back the proof while the container is already
			// stopped, which would leave the row without a zero proof forever.
			*retirements = append(*retirements, legacyRetirement{instance: id, container: c})
			return nil
		}
		_, e := tx.Exec(ctx, `update core_instances set container_id=$2,container_name=$3,address=$3||':8080',state='stopped',weight=0,lifecycle_error=case when cleanup_blocked_at is not null or lifecycle_error=$4 then lifecycle_error else 'legacy Compose core retired' end,updated_at=now() where id=$1`, id, c.ID, containerName(c), pruneLabelsError)
		return e
	}
	if state == "pruned" || state == "pruning" {
		return nil
	}
	if state == "stopped" && c.State == "running" {
		if e := r.Docker.Stop(ctx, c.ID, 30*time.Second); e != nil {
			return e
		}
		c.State = "exited"
	}
	containerID = &c.ID
	if len(c.Names) > 0 {
		name = strings.TrimPrefix(c.Names[0], "/")
	}
	if c.Labels[VersionLabel] != version {
		return ErrConflict
	}
	if shouldRestart(state, c.State, row.blocked) {
		if _, e := tx.Exec(ctx, `update core_instances set state='pending',config_revision_applied=null,last_controlled_at=null,lifecycle_error='reload Caddy DNS' where id=$1`, id); e != nil {
			return e
		}
		*starts = append(*starts, c.ID)
		c.State = "running"
	}
	desired := "stopped"
	if c.State == "running" {
		desired = "running"
	}
	// Reconciliation owns lifecycle_error for container state, but must not
	// erase two markers it did not produce: the pending Caddy DNS reload and
	// the alertable labels-incomplete retention.
	if _, e := tx.Exec(ctx, `update core_instances set container_id=$2,container_name=$3,address=$3||':8080',state=case when state in ('draining','stopping','pruning','pruned','failed') then state else $4 end,updated_at=now(),
 lifecycle_error=case when lifecycle_error in ('reload Caddy DNS',$5) then lifecycle_error else nullif($6,'') end where id=$1`, id, containerID, name, desired, pruneLabelsError, c.Status); e != nil {
		return e
	}
	return nil
}

// adoptUntrackedContainers registers containers that have no instance row yet.
// A container without a deployment label is left alone for manual retirement.
func (r *Runtime) adoptUntrackedContainers(ctx context.Context, tx pgx.Tx, byInstance map[string]Container, starts *[]string) error {
	for id, c := range byInstance {
		if c.Labels[DeploymentLabel] == "" {
			if c.State == "running" {
				slog.Warn("untracked legacy core left running pending manual retirement", "instance", id, "container", c.Name)
			}
			continue
		}
		version := c.Labels[VersionLabel]
		versionID, e := r.registerObservedVersion(ctx, tx, c, version)
		if e != nil {
			return e
		}
		name := containerName(c)
		deployment := c.Labels[DeploymentLabel]
		var recorded bool
		if e := tx.QueryRow(ctx, `select exists(select 1 from core_deployments where id=$1)`, deployment).Scan(&recorded); e != nil {
			return e
		}
		if !recorded {
			slog.Warn("untracked managed core has no deployment record; leaving it for manual retirement", "instance", id, "container", name, "deployment", deployment)
			continue
		}
		if _, e := tx.Exec(ctx, `insert into core_instances(id,version_id,container_id,container_name,address,weight,state,inflight,state_dir,spool_unacked,deployment_id)
		values($1,$2,$3,$4,$4||':8080',0,'pending',0,$5,0,$6) on conflict(id) do nothing`, id, versionID, c.ID, name, r.StateHostDir, deployment); e != nil {
			return e
		}
		if c.State != "running" {
			*starts = append(*starts, c.ID)
		}
	}
	return nil
}

// registerObservedVersion resolves the version row of a container the database
// does not know yet, starting it once so the peer can report the image metadata
// needed to register the version.
func (r *Runtime) registerObservedVersion(ctx context.Context, tx pgx.Tx, c Container, version string) (string, error) {
	var versionID string
	e := tx.QueryRow(ctx, `select id::text from core_versions where version=$1`, version).Scan(&versionID)
	if !errors.Is(e, pgx.ErrNoRows) {
		return versionID, e
	}
	name := strings.TrimPrefix(c.Name, "/")
	if len(c.Names) > 0 {
		name = strings.TrimPrefix(c.Names[0], "/")
	}
	// The image metadata needed to register this version lives in the
	// running process, so this probe start stays inline. Usage
	// accounting no longer depends on this boot's pull: the spool is
	// attached before the data plane starts.
	if c.State != "running" {
		if e := r.Docker.Start(ctx, c.ID); e != nil {
			return "", e
		}
	}
	meta, metaErr := r.Peer.Meta(ctx, name+":8080")
	if metaErr != nil {
		return "", metaErr
	}
	if meta.Compatible() != nil || meta.Version != version {
		return "", ErrCompatibility
	}
	versionID = uuid.NewString()
	_, e = tx.Exec(ctx, `insert into core_versions(id,version,image_ref,protocol_version,config_schema_min,config_schema_max,build_commit) values($1,$2,$3,$4,$5,$6,$7) on conflict(version) do nothing`, versionID, version, c.Image, meta.Protocol, meta.SchemaMin, meta.SchemaMax, meta.Build.Commit)
	if e == nil {
		e = tx.QueryRow(ctx, `select id::text from core_versions where version=$1`, version).Scan(&versionID)
	}
	if e != nil {
		return "", e
	}
	return versionID, nil
}

type legacyRetirement struct {
	instance  string
	container Container
}

// retireLegacyCore verifies and stops one legacy Compose core after the main
// reconcile transaction committed. Keeping it out of that transaction means a
// later row's failure can no longer roll back the proof after Docker.Stop has
// already made the container non-running.
func (r *Runtime) retireLegacyCore(ctx context.Context, retirement legacyRetirement) error {
	name := strings.TrimPrefix(retirement.container.Name, "/")
	if len(retirement.container.Names) > 0 {
		name = strings.TrimPrefix(retirement.container.Names[0], "/")
	}
	// Hold the row lock across the status probe, the stop and the proof write.
	// The reconcile transaction has already committed, so a plain re-read would
	// let a heartbeat commit a newer nonzero observation between the probe and
	// the proof; the proof write would then overwrite that invalidation.
	retireCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 50*time.Second)
	defer cancel()
	tx, e := r.database().Begin(retireCtx)
	if e != nil {
		return e
	}
	defer tx.Rollback(retireCtx)
	var weight int
	var state string
	var deployment *string
	if e := tx.QueryRow(retireCtx, `select weight,state,deployment_id::text from core_instances i where i.id=$1 for update of i`, retirement.instance).Scan(&weight, &state, &deployment); e != nil {
		return e
	}
	if deployment != nil || weight != 0 || state == "pruned" || state == "pending" {
		slog.Warn("legacy Compose core retirement skipped; row changed", "instance", retirement.instance, "state", state, "weight", weight)
		return nil
	}
	statusCtx, statusCancel := context.WithTimeout(retireCtx, 5*time.Second)
	observed, statusErr := r.Peer.Status(statusCtx, name+":8080", retirement.instance)
	statusCancel()
	observedAt := time.Now().UTC()
	if statusErr != nil || observed.Validate(observedAt) != nil || observed.Instance != retirement.instance || *observed.Inflight != 0 || observed.Spool.Unacked == nil || *observed.Spool.Unacked != 0 {
		slog.Warn("legacy Compose core retirement deferred until status confirms zero inflight and spool", "instance", retirement.instance, "container", name, "error", statusErr)
		return nil
	}
	if e := r.Docker.Stop(retireCtx, retirement.container.ID, 30*time.Second); e != nil {
		slog.Warn("legacy Compose core retirement stop failed", "instance", retirement.instance, "container", name, "error", e)
		return nil
	}
	statusRaw, e := json.Marshal(observed)
	if e != nil {
		return e
	}
	// The pre-stop status is the only zero proof a legacy core can have: no
	// deployment drains it, so the retirement verification is recorded as the
	// proof and the prune gate can later delete it automatically.
	// The container is already stopped, so the row may be running or draining;
	// only a pruned row must not be resurrected. The transaction is detached
	// because the reconcile context may expire during Docker.Stop; the row lock
	// is held until commit so a later heartbeat cannot rewrite this proof.
	tag, e := tx.Exec(retireCtx, `update core_instances set container_id=$2,container_name=$3,address=$3||':8080',state='stopped',weight=0,inflight=$4,spool_unacked=$5,control_status=$7,observed_at=$6,draining_started_at=least(coalesce(draining_started_at,$6),$6),stopped_at=coalesce(stopped_at,now()),spool_zero_at=$6,lifecycle_error='legacy Compose core retired',updated_at=now() where id=$1 and deployment_id is null and weight=0 and state <> 'pruned'`, retirement.instance, retirement.container.ID, containerName(retirement.container), *observed.Inflight, *observed.Spool.Unacked, observedAt, statusRaw)
	if e != nil {
		return e
	}
	if tag.RowsAffected() == 0 {
		slog.Warn("legacy Compose core retirement did not apply; row changed", "instance", retirement.instance)
	}
	return tx.Commit(retireCtx)
}
