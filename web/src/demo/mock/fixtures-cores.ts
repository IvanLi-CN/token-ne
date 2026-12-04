import type { Deployment, Instance, Spool, Version } from "../../features/cores/api";
import type { SceneId } from "../scenes";
import { fixtureId, fixturePrefix, iso } from "./fixture-kit";
import type { CoresSnapshot } from "./state-types";

const HOUR = 3_600_000;
const MINUTE = 60_000;

function buildVersions(legacyActive = false): Version[] {
  return [
    {
      id: fixtureId("version", 0),
      version: "1.2.0",
      image_ref: "registry.invalid/token-ne/core:1.2.0",
      image_digest: `sha256:${"1".repeat(64)}`,
      protocol_version: 1,
      config_schema_min: 1,
      config_schema_max: 2,
      state: "ready",
    },
    {
      id: fixtureId("version", 1),
      version: "1.3.0",
      image_ref: "registry.invalid/token-ne/core:1.3.0",
      image_digest: `sha256:${"2".repeat(64)}`,
      protocol_version: 1,
      config_schema_min: 1,
      config_schema_max: 2,
      state: "ready",
    },
    {
      id: fixtureId("version", 2),
      version: "1.1.0",
      image_ref: "registry.invalid/token-ne/core:1.1.0",
      ...(legacyActive ? { image_digest: `sha256:${"3".repeat(64)}` } : {}),
      protocol_version: 1,
      config_schema_min: 1,
      config_schema_max: 1,
      state: legacyActive ? "ready" : "registered",
    },
  ];
}

function runningInstance(now: number, index: number, version: string, weight: number): Instance {
  return {
    id: fixtureId("core", index),
    version,
    container_name: `${fixturePrefix}-core-${version.replaceAll(".", "-")}-${index + 1}`,
    weight,
    state: "running",
    inflight: Math.max(0, 12 - index * 5),
    config_revision_applied: 42,
    config_revision_desired: 42,
    config_source: "control_plane",
    last_heartbeat_at: iso(now - 8_000),
  };
}

function stoppedInstance(now: number): Instance {
  return {
    id: fixtureId("core", 2),
    version: "1.1.0",
    container_name: `${fixturePrefix}-core-1-1-1`,
    weight: 0,
    state: "stopped",
    inflight: 0,
    config_revision_applied: 41,
    config_revision_desired: 41,
    config_source: "control_plane",
    last_heartbeat_at: iso(now - 3 * HOUR),
  };
}

export function buildCores(now: number, scene: SceneId, preset = "default"): CoresSnapshot {
  const coresScene = scene === "cores" || scene === "core-deployments";
  const deploymentsScene = scene === "core-deployments";
  const threeActive = coresScene && preset === "three-active";
  const versions = buildVersions(threeActive);
  const instances = threeActive
    ? [
        runningInstance(now, 0, "1.2.0", 50),
        runningInstance(now, 1, "1.3.0", 50),
        runningInstance(now, 3, "1.1.0", 50),
      ]
    : [
        runningInstance(now, 0, "1.2.0", deploymentsScene ? 50 : coresScene ? 0 : 90),
        runningInstance(now, 1, "1.3.0", deploymentsScene ? 50 : coresScene ? 100 : 10),
        stoppedInstance(now),
      ];
  const deployments: Deployment[] = threeActive
    ? [
        {
          id: fixtureId("deployment", 0),
          from_version: "1.2.0",
          to_version: "1.3.0",
          state: "shifting",
          target_weights: {
            [instances[0].id]: 50,
            [instances[1].id]: 50,
          },
          next_weights: {
            [instances[0].id]: 0,
            [instances[1].id]: 100,
          },
          auto_advance: false,
          created_at: iso(now - 10 * MINUTE),
          updated_at: iso(now - 5 * MINUTE),
          weight_history: [
            {
              at: iso(now - 10 * MINUTE),
              weights: {
                [instances[0].id]: 100,
                [instances[1].id]: 0,
                [instances[2].id]: 50,
              },
            },
            {
              at: iso(now - 5 * MINUTE),
              weights: {
                [instances[0].id]: 50,
                [instances[1].id]: 50,
                [instances[2].id]: 50,
              },
            },
          ],
        },
      ]
    : deploymentsScene
      ? [
          {
            id: fixtureId("deployment", 0),
            from_version: "1.2.0",
            to_version: "1.3.0",
            state: "shifting",
            target_weights: { [instances[0].id]: 50, [instances[1].id]: 50 },
            next_weights: { [instances[0].id]: 0, [instances[1].id]: 100 },
            auto_advance: false,
            updated_at: iso(now - 5 * MINUTE),
            weight_history: [
              {
                at: iso(now - 10 * MINUTE),
                weights: { [instances[0].id]: 100, [instances[1].id]: 0 },
              },
              {
                at: iso(now - 5 * MINUTE),
                weights: { [instances[0].id]: 50, [instances[1].id]: 50 },
              },
            ],
          },
        ]
      : coresScene
        ? [
            {
              id: fixtureId("deployment", 0),
              from_version: "1.2.0",
              to_version: "1.3.0",
              state: "completed",
              target_weights: { [instances[0].id]: 0, [instances[1].id]: 100 },
              next_weights: null,
              auto_advance: false,
              created_at: iso(now - 14 * MINUTE),
              updated_at: iso(now - 8 * MINUTE),
              weight_history: [
                {
                  at: iso(now - 14 * MINUTE),
                  weights: { [instances[0].id]: 100, [instances[1].id]: 0 },
                },
                {
                  at: iso(now - 12 * MINUTE),
                  weights: { [instances[0].id]: 90, [instances[1].id]: 10 },
                },
                {
                  at: iso(now - 10 * MINUTE),
                  weights: { [instances[0].id]: 50, [instances[1].id]: 50 },
                },
                {
                  at: iso(now - 8 * MINUTE),
                  weights: { [instances[0].id]: 0, [instances[1].id]: 100 },
                },
              ],
            },
          ]
        : [
            {
              id: fixtureId("deployment", 1),
              from_version: "1.1.0",
              to_version: "1.2.0",
              state: "completed",
              target_weights: { [instances[0].id]: 100 },
              next_weights: null,
              auto_advance: false,
              updated_at: iso(now - 26 * HOUR),
            },
          ];
  return { versions, instances, deployments };
}

export function buildSpool(instances: Instance[]): Spool[] {
  return instances.map((instance) => ({
    instance_id: instance.id,
    attached: true,
    unacked_events: instance.state === "stopped" ? 16 : 0,
    bytes: instance.state === "stopped" ? 8192 : 0,
    dropped_total: 0,
  }));
}
