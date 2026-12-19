import { describe, expect, it } from "vitest";
import { presetsFor } from "../scenes";
import {
  commitProxyImport,
  createDemoState,
  createEgressProxy,
  createProxySubscription,
  previewProxyImport,
  refreshRetentionTask,
  removeEgressProxy,
  updateDemoScheduledTaskSchedule,
  updateEgressProxy,
  updateProxySubscription,
  updateUpstream,
} from "./state";

const share = { persona: "operator", network: "instant", data: "full" } as const;

describe("proxy scene presets", () => {
  it("exposes review states for every proxy inventory shape", () => {
    expect(presetsFor("proxy").map((preset) => preset.id)).toEqual([
      "default",
      "empty",
      "subscriptions-only",
      "failures",
      "manual-only",
      "all-disabled",
    ]);
  });

  it("seeds empty, partial and failure inventories", () => {
    const full = createDemoState("proxy", "default", share);
    expect([full.proxySubscriptions.length, full.egressProxies.length]).toEqual([2, 6]);

    const empty = createDemoState("proxy", "empty", share);
    expect([empty.proxySubscriptions.length, empty.egressProxies.length]).toEqual([0, 0]);
    expect(empty.proxyRuns).toEqual({});

    const only = createDemoState("proxy", "subscriptions-only", share);
    expect(only.proxySubscriptions).toHaveLength(2);
    expect(only.proxySubscriptions.every((row) => row.node_count === 0)).toBe(true);
    expect(only.egressProxies).toHaveLength(0);

    const failures = createDemoState("proxy", "failures", share);
    expect(failures.proxySubscriptions.every((row) => row.last_error)).toBe(true);
    expect(failures.egressProxies.map((row) => row.runtime_state)).toEqual([
      "degraded",
      "disabled",
    ]);
    expect(failures.egressProxies[1].source_state).toBe("missing");
  });

  it("keeps manual-only and all-disabled states distinct", () => {
    const manual = createDemoState("proxy", "manual-only", share);
    expect(manual.proxySubscriptions).toHaveLength(0);
    expect(manual.egressProxies).toHaveLength(3);
    expect(manual.egressProxies.every((row) => row.source === "manual")).toBe(true);

    const disabled = createDemoState("proxy", "all-disabled", share);
    expect(
      disabled.proxySubscriptions.every((row) => !row.enabled && row.next_run_at === null),
    ).toBe(true);
    expect(disabled.egressProxies.every((row) => !row.enabled && !row.effective_enabled)).toBe(
      true,
    );
  });
});

describe("cores presets", () => {
  it("exposes the three-active preset", () => {
    expect(presetsFor("cores").map((preset) => preset.id)).toEqual(["default", "three-active"]);
  });

  it("uses a shiftable deployment for the deployment records scene", () => {
    const state = createDemoState("core-deployments", "default", share);
    const deployment = state.cores.deployments[0];
    expect(deployment?.state).toBe("shifting");
    expect(deployment?.next_weights).not.toBeNull();
    expect(deployment?.weight_history?.length).toBeGreaterThan(1);
  });

  it("seeds three active versions for the legacy conflict preset", () => {
    const state = createDemoState("cores", "three-active", share);
    const active = state.cores.instances.filter(
      (instance) => instance.weight > 0 && instance.state === "running",
    );
    expect(active.map((instance) => instance.version).sort()).toEqual(["1.1.0", "1.2.0", "1.3.0"]);
    expect(active.map((instance) => instance.weight)).toEqual([50, 50, 50]);
    expect(active.every((instance) => instance.inflight >= 0)).toBe(true);
  });
});

describe("proxy subscription scheduling", () => {
  it("projects one global cadence across every subscription row", () => {
    const state = createDemoState("proxy", "default", share);
    const task = state.scheduledTasks[0];
    expect(task.cron_expression).toBe("0 * * * *");
    expect(task.interval_seconds).toBe(3600);
    expect(
      state.proxySubscriptions.every(
        (row) =>
          row.cron_expression === task.cron_expression &&
          row.interval_seconds === task.interval_seconds,
      ),
    ).toBe(true);
  });

  it("inherits the current global task when cron is omitted", () => {
    const state = createDemoState("proxy", "default", share);
    const key = state.scheduledTasks[0].key;
    expect(updateDemoScheduledTaskSchedule(state, key, "*/5 * * * *")).toMatchObject({
      cron_expression: "*/5 * * * *",
      interval_seconds: 300,
    });

    const created = createProxySubscription(state, {
      name: "demo-scene-new-subscription",
      url: "https://new-subscription.demo-scene.invalid/api/subscribe",
      enabled: true,
    });
    expect(created).toMatchObject({ cron_expression: "*/5 * * * *", interval_seconds: 300 });
    expect(state.scheduledTasks[0].cron_expression).toBe("*/5 * * * *");

    const updated = updateProxySubscription(state, created.id, {
      name: "demo-scene-renamed-subscription",
      enabled: false,
    });
    expect(updated).toMatchObject({ cron_expression: "*/5 * * * *", interval_seconds: 300 });
    expect(
      state.proxySubscriptions.every(
        (row) => row.cron_expression === "*/5 * * * *" && row.interval_seconds === 300,
      ),
    ).toBe(true);
  });

  it("keeps the retention task on its own cadence", () => {
    const state = createDemoState("proxy", "default", share);
    const retention = state.scheduledTasks.find((row) => row.kind === "retention.prune");
    expect(retention).toMatchObject({ cron_expression: "*/10 * * * *", interval_seconds: 600 });
    const delta = new Date(retention?.next_run_at ?? 0).getTime() - Date.now();
    expect(delta).toBeGreaterThan(0);
    expect(delta).toBeLessThanOrEqual(600_000 + 1_000);
    expect(updateDemoScheduledTaskSchedule(state, "retention.prune", "*/5 * * * *")).toMatchObject({
      cron_expression: "*/5 * * * *",
      interval_seconds: 300,
    });
    expect(state.proxySubscriptions.every((row) => row.cron_expression === "0 * * * *")).toBe(true);
    createProxySubscription(state, {
      name: "demo-scene-retention-independent",
      url: "https://retention.demo-scene.invalid/api/subscribe",
      enabled: true,
    });
    expect(
      state.scheduledTasks.find((row) => row.kind === "retention.prune")?.cron_expression,
    ).toBe("*/5 * * * *");
    expect(refreshRetentionTask(state)?.run.task_key).toBe("retention.prune");
  });
});

describe("proxy import preview", () => {
  it("decodes a Base64-encoded subscription body", () => {
    const encoded = btoa(
      "vless://11111111-1111-4111-8111-111111111111@proxy.example.com:443?security=tls#Base64%20node",
    );
    const preview = previewProxyImport(encoded);
    expect(preview.format).toBe("base64");
    expect(preview.entries).toHaveLength(1);
    expect(preview.entries[0]).toMatchObject({ status: "valid", protocol: "vless" });
  });
});

describe("proxy scheduled task projection", () => {
  it("ignores stale failures from disabled subscriptions", () => {
    const state = createDemoState("proxy", "default", share);
    expect(state.proxySubscriptions.some((row) => !row.enabled && row.last_error)).toBe(true);
    expect(state.scheduledTasks[0]).toMatchObject({
      last_status: "succeeded",
      last_error: null,
      consecutive_failures: 0,
    });
  });

  it("clears the projection when every subscription is disabled", () => {
    const state = createDemoState("proxy", "all-disabled", share);
    expect(state.scheduledTasks[0]).toMatchObject({
      last_status: null,
      last_error: null,
      consecutive_failures: 0,
      next_run_at: expect.any(String),
    });
  });

  it("derives failure from the enabled subscription", () => {
    const state = createDemoState("proxy", "failures", share);
    expect(state.scheduledTasks[0]).toMatchObject({
      last_status: "failed",
      last_error: "proxy_subscription_fetch_timeout",
      consecutive_failures: 4,
    });
  });

  it("keeps the failure preset run history consistent with last_success_at", () => {
    const state = createDemoState("proxy", "failures", share);
    for (const subscription of state.proxySubscriptions) {
      const runs = state.proxyRuns[subscription.id] ?? [];
      expect(runs.some((run) => run.status === "succeeded")).toBe(
        subscription.last_success_at !== null,
      );
    }
  });
});

describe("egress profile lifecycle", () => {
  const profile = {
    name: "demo-scene-lazy-port",
    protocol: "http" as const,
    server: "lazy.demo-scene.invalid",
    port: 8080,
    enabled: false,
  };

  it("allocates an inbound port on first enable and keeps it afterwards", () => {
    const state = createDemoState("proxy", "manual-only", share);
    const created = createEgressProxy(state, profile);
    expect(created.inbound_port).toBeNull();

    const enabled = updateEgressProxy(state, created.id, { ...profile, enabled: true });
    expect(enabled?.inbound_port).toEqual(expect.any(Number));

    const disabled = updateEgressProxy(state, created.id, profile);
    expect(disabled?.inbound_port).toBe(enabled?.inbound_port);

    const reenabled = updateEgressProxy(state, created.id, { ...profile, enabled: true });
    expect(reenabled?.inbound_port).toBe(enabled?.inbound_port);
  });

  it("allocates a port when an upstream binds a never-enabled profile", () => {
    const state = createDemoState("proxy", "manual-only", share);
    const spare = state.egressProxies.find((row) => row.inbound_port === null);
    const upstream = state.upstreams[0];
    if (!spare || !upstream) throw new Error("fixture missing a spare profile or upstream");

    const updated = updateUpstream(state, upstream.id, {
      name: upstream.name,
      kind: upstream.kind,
      base_url: upstream.base_url,
      auth_style: upstream.auth_style,
      enabled: upstream.enabled,
      egress_proxy_ids: [spare.id],
      models: upstream.models,
    });
    expect(updated?.egress_proxy_ids).toEqual([spare.id]);
    expect(state.egressProxies.find((row) => row.id === spare.id)?.inbound_port).toEqual(
      expect.any(Number),
    );
  });

  it("never reuses a fixture id after a delete", () => {
    const state = createDemoState("proxy", "empty", share);
    const first = createEgressProxy(state, profile);
    const second = createEgressProxy(state, { ...profile, name: "demo-scene-second-port" });
    expect(removeEgressProxy(state, first.id)).toBe(true);
    const third = createEgressProxy(state, { ...profile, name: "demo-scene-third-port" });
    expect(new Set([first.id, second.id, third.id]).size).toBe(3);
    expect(third.id).not.toBe(second.id);
  });
});

describe("proxy import formats", () => {
  it("parses Clash proxies and https share links", () => {
    const clash = previewProxyImport(
      "proxies:\n  - name: clash-one\n    type: vless\n    server: clash.demo-scene.invalid\n    port: 443\n",
    );
    expect(clash.format).toBe("clash");
    expect(clash.entries).toHaveLength(1);
    expect(clash.entries[0]).toMatchObject({
      status: "valid",
      protocol: "vless",
      server: "clash.demo-scene.invalid",
    });

    const secure = previewProxyImport("https://user:pass@proxy.demo-scene.invalid:8443#Secure");
    expect(secure.entries[0]).toMatchObject({ status: "valid", protocol: "http", port: 8443 });
    expect(JSON.parse(secure.entries[0].tls ?? "{}")).toMatchObject({ mode: "tls" });
  });

  it("normalizes omitted transport/TLS defaults in identity", () => {
    const state = createDemoState("proxy");
    const first = commitProxyImport(
      state,
      "vless://demo-scene@identity.demo-scene.invalid:443#one",
    );
    expect(first.imported).toBe(1);
    const second = commitProxyImport(
      state,
      "vless://demo-scene@identity.demo-scene.invalid:443?type=tcp&security=none#two",
    );
    expect(second.imported).toBe(0);
    expect(second.skipped).toBe(1);
  });
});

it("drops upstream bindings to egress profiles removed by a preset", () => {
  for (const preset of ["empty", "subscriptions-only"]) {
    const state = createDemoState("proxy", preset, share);
    expect(state.upstreams.every((upstream) => upstream.egress_proxy_ids.length === 0)).toBe(true);
  }
});

describe("proxy import identity", () => {
  it("deduplicates by node identity instead of display name", () => {
    const state = createDemoState("proxy", "empty", share);
    const content = [
      "vless://demo-scene@one.demo-scene.invalid:443?type=ws&path=%2Fray#demo-scene-node",
      "vless://demo-scene@one.demo-scene.invalid:443?type=ws&path=%2Fray#demo-scene-alias",
    ].join("\n");
    const preview = previewProxyImport(content);
    expect(preview.entries.filter((entry) => entry.status === "valid")).toHaveLength(1);
    expect(preview.entries.filter((entry) => entry.status === "duplicate")).toHaveLength(1);

    const first = commitProxyImport(state, content);
    expect(first).toMatchObject({ imported: 1, skipped: 1, rejected: 0 });
    expect(first.entries.filter((entry) => entry.status === "duplicate")).toHaveLength(1);

    const second = commitProxyImport(state, content);
    expect(second).toMatchObject({ imported: 0, skipped: 2, rejected: 0 });
  });

  it("deduplicates identical links before duplicate-name rejection", () => {
    const state = createDemoState("proxy", "empty", share);
    const link = "vless://demo-scene@one.demo-scene.invalid:443#demo-scene-identical";
    const preview = previewProxyImport(`${link}\n${link}`);
    expect(preview.entries.filter((entry) => entry.status === "valid")).toHaveLength(1);
    expect(preview.entries.filter((entry) => entry.status === "duplicate")).toHaveLength(1);
    const result = commitProxyImport(state, `${link}\n${link}`);
    expect(result).toMatchObject({ imported: 1, skipped: 1, rejected: 0 });
  });

  it("rejects a display name already used by an existing proxy", () => {
    const state = createDemoState("proxy", "empty", share);
    commitProxyImport(state, "vless://demo-scene@one.demo-scene.invalid:443#demo-scene-shared");
    const result = commitProxyImport(
      state,
      "vless://demo-scene@two.demo-scene.invalid:443#demo-scene-shared",
    );
    expect(result).toMatchObject({ imported: 0, skipped: 0, rejected: 1 });
    expect(result.entries[0]).toMatchObject({ status: "invalid", code: "conflict" });
  });

  it("rejects duplicate display names inside one import", () => {
    const state = createDemoState("proxy", "empty", share);
    const result = commitProxyImport(
      state,
      [
        "vless://demo-scene@one.demo-scene.invalid:443#demo-scene-shared",
        "vless://demo-scene@two.demo-scene.invalid:443#demo-scene-shared",
      ].join("\n"),
    );
    expect(result).toMatchObject({ imported: 0, skipped: 0, rejected: 2 });
    expect(
      result.entries.every(
        (entry) => entry.status === "invalid" && entry.code === "duplicate_name",
      ),
    ).toBe(true);
  });

  it("separates nodes by transport options", () => {
    const state = createDemoState("proxy", "empty", share);
    const result = commitProxyImport(
      state,
      [
        "vless://demo-scene@one.demo-scene.invalid:443?type=ws&path=%2Fa#demo-scene-a",
        "vless://demo-scene@one.demo-scene.invalid:443?type=grpc&serviceName=svc#demo-scene-b",
      ].join("\n"),
    );
    expect(result).toMatchObject({ imported: 2, skipped: 0 });
  });

  it("treats rotated credentials as a distinct node", () => {
    const state = createDemoState("proxy", "empty", share);
    commitProxyImport(
      state,
      "vless://demo-scene:first-secret@one.demo-scene.invalid:443#demo-scene-first",
    );
    const result = commitProxyImport(
      state,
      "vless://demo-scene:second-secret@one.demo-scene.invalid:443#demo-scene-second",
    );
    expect(result).toMatchObject({ imported: 1, skipped: 0 });
  });
});

it("keeps sparse request downstream keys inside the sparse key catalogue", () => {
  const state = createDemoState("requests", undefined, { ...share, data: "sparse" });
  const keyNames = new Map(state.keys.map((key) => [key.id, key.name]));
  expect(state.requests.length).toBeGreaterThan(0);
  for (const row of state.requests) {
    expect(keyNames.get(row.downstream_key_id ?? "")).toBe(row.downstream_key_name);
  }
});
