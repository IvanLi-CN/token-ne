-- +goose Up
-- Instances stopped before 00013 introduced the durable spool-zero proof kept
-- their last observed status but lost the bookkeeping, so the prune gate can
-- never open for them. Reconstruct the proof only from facts already recorded:
-- the instance is stopped at weight zero, its last status reported no inflight
-- requests and an empty spool, and the deployment that retired it reached
-- `completed` immediately after that observation. The drain gate stops an
-- instance and the same pass completes the deployment, so a completion more than
-- five minutes later is not evidence of a drain. A force drain is the only stop
-- that bypasses the gate inside that window; its audit excludes the row. That
-- audit is pruned after 90 days, so an upgrade arriving later cannot distinguish
-- an old force drain from a replay-cleared drain by audit alone; the five-minute
-- window narrows the gap. Multi-replica drains may stop an instance more than
-- five minutes before the deployment completes; those rows stay unproven rather
-- than being guessed.
--
-- A replay clears and re-anchors draining_started_at; for a stopped row the
-- recorded drain observation is the earliest anchor the proof may use.

with retired as (
  select i.id::text as id,
         i.observed_at,
         d.updated_at as completed_at
  from core_instances i
  join lateral (
    select d.id, d.state, d.updated_at, d.created_at
    from core_deployments d
    where d.id is distinct from i.deployment_id
      and (d.progress->'from_weights') ? (i.id::text)
    order by d.created_at desc
    limit 1
  ) d on true
  where i.deployment_id is not null
    and i.state = 'stopped'
    and i.weight = 0
    and i.pruned_at is null
    and i.spool_zero_at is null
    and i.observed_at is not null
    and i.spool_unacked = 0
    and i.control_status->>'inflight' = '0'
    and i.control_status->'spool'->>'unacked_events' = '0'
    and d.state = 'completed'
    and d.created_at <= i.observed_at
    and d.updated_at >= i.observed_at
    and d.updated_at <= i.observed_at + interval '5 minutes'
    and not exists (
      select 1 from audit_events a
      where a.action = 'core.instance.force_drain'
        and a.target_id = i.id::text
    )
)
update core_instances i
set spool_zero_at = r.observed_at,
    draining_started_at = least(coalesce(i.draining_started_at, r.observed_at), r.observed_at),
    stopped_at = coalesce(stopped_at, r.observed_at),
    cleanup_blocked_at = null,
    updated_at = now()
from retired r
where i.id::text = r.id;

-- A legacy Compose core has no deployment. Its retirement verified the same
-- zero condition while the core was still online and stopped it immediately, so
-- that observation is the retirement proof. Heartbeats write observed_at and
-- last_heartbeat_at in one statement; a drain poll writes observed_at without a
-- heartbeat, so the timestamp check alone does not prove a retirement, and the
-- force-drain audit excludes the stop that bypassed the gate. The fallback path
-- for an already-stopped container writes the same marker without a status poll,
-- so historical rows cannot be fully distinguished; the timestamp check only
-- rules out heartbeat-written observations.
update core_instances i
set spool_zero_at = observed_at,
    draining_started_at = coalesce(draining_started_at, observed_at),
    stopped_at = coalesce(stopped_at, observed_at),
    cleanup_blocked_at = null,
    updated_at = now()
where i.deployment_id is null
  and i.state = 'stopped'
  and i.weight = 0
  and i.pruned_at is null
  and i.spool_zero_at is null
  and i.observed_at is not null
  and i.spool_unacked = 0
  and i.lifecycle_error = 'legacy Compose core retired'
  and i.control_status->>'inflight' = '0'
  and i.control_status->'spool'->>'unacked_events' = '0'
  and (i.draining_started_at is null or i.draining_started_at <= i.observed_at)
  and (i.last_heartbeat_at is null or i.observed_at > i.last_heartbeat_at)
  and not exists (
    select 1 from audit_events a
    where a.action = 'core.instance.force_drain'
      and a.target_id = i.id::text
  );

-- +goose Down
-- The proof records a drain that already finished; dropping it would recreate
-- the dead end this migration closes. Keep it on rollback.
select 1;
