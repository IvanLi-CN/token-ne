import type { Deployment, Instance, Spool, Version } from "../../features/cores/api";
import type { DownstreamKey } from "../../features/keys/api";
import type { Model } from "../../features/models/api";
import type { ProxySubscription, ProxySubscriptionRun } from "../../features/proxy/api";
import type { RequestSummary } from "../../features/requests/api";
import { cronApproxSeconds } from "../../features/schedule/cron";
import type { SystemAPIKey } from "../../features/system-api-keys/api";
import type { ScheduledTask } from "../../features/tasks/api";
import type { EgressProxy, Upstream } from "../../features/upstreams/api";
import type {
  AdminUser,
  AuthConfig,
  AuthSettings,
  Billing,
  Feature,
  RuntimeVersion,
  UpstreamPolicy,
} from "../../lib/api";
import { type ProxyPresetData, presetFor, type SceneId } from "../scenes";
import type { PersonaId, ShareState } from "../share-state";
import { fixtureId, fixturePrefix, iso } from "./fixture-kit";
import type { CoresSnapshot, DemoState } from "./state-types";

const HOUR = 3_600_000;
const MINUTE = 60_000;

/** The single scheduler cadence every subscription row projects. */
const DEFAULT_GLOBAL_CRON = "0 * * * *";

function usd(input: number, output: number): Billing {
  return {
    input_usd_per_mtok: input,
    cached_input_usd_per_mtok: Number((input / 10).toFixed(2)),
    output_usd_per_mtok: output,
  };
}

export function adminUser(persona: PersonaId): AdminUser {
  return { id: `${fixturePrefix}-admin-${persona}`, username: `${fixturePrefix}-${persona}` };
}

export function personaUsername(persona: PersonaId): string {
  return adminUser(persona).username;
}

function buildModels(now: number, variant: ShareState["data"]): Model[] {
  const rows: Array<[string, string, boolean, Billing]> = [
    ["demo-scene-atlas", "atlas-1", true, usd(3, 15)],
    ["demo-scene-atlas-mini", "atlas-mini-1", true, usd(0.6, 2.4)],
    ["demo-scene-orion", "orion-2", variant === "full", usd(5, 20)],
  ];
  return rows.map(([modelId, upstreamModel, enabled, prices]) => ({
    model_id: modelId,
    enabled,
    default_upstream_model: upstreamModel === modelId ? null : upstreamModel,
    shutdown_date: null,
    billing: prices,
    billing_state: {
      source: "manual",
      source_id: null,
      locked: false,
      price_revision_id: `${fixturePrefix}-price-revision-${modelId}`,
      revision_created_at: iso(now - 72 * HOUR),
      updated_at: iso(now - 3 * HOUR),
    },
    created_at: iso(now - 72 * HOUR),
    updated_at: iso(now - 3 * HOUR),
  }));
}

function buildUpstreams(now: number, variant: ShareState["data"]): Upstream[] {
  const primary: Upstream = {
    id: fixtureId("upstream", 0),
    name: "Atlas 演示上游",
    kind: "api_key",
    base_url: "https://upstream-demo-scene.invalid/v1",
    auth_style: "bearer",
    enabled: true,
    egress_proxy_id: fixtureId("egress", 0),
    request_compression_algorithm: "gzip",
    connect_timeout_ms: 5000,
    first_byte_timeout_ms: 30000,
    idle_timeout_ms: 60000,
    models: [
      {
        upstream_model_id: "atlas-1",
        model_id: "demo-scene-atlas",
        enabled: true,
      },
      {
        upstream_model_id: "atlas-mini-1",
        model_id: "demo-scene-atlas-mini",
        enabled: true,
      },
    ],
    api_key_hint: "sk-demo-scene-…4f2a",
    capabilities_revision: 7,
    created_at: iso(now - 96 * HOUR),
    updated_at: iso(now - 5 * HOUR),
  };
  if (variant === "sparse") return [primary];
  return [
    primary,
    {
      id: fixtureId("upstream", 1),
      name: "Orion 备用上游",
      kind: "api_key",
      base_url: "https://upstream-backup-demo-scene.invalid/v1",
      auth_style: "api_key",
      enabled: false,
      egress_proxy_id: fixtureId("egress", 1),
      request_compression_algorithm: null,
      connect_timeout_ms: 8000,
      first_byte_timeout_ms: 45000,
      idle_timeout_ms: 60000,
      models: [
        {
          upstream_model_id: "orion-2",
          model_id: "demo-scene-orion",
          enabled: true,
        },
      ],
      api_key_hint: "sk-demo-scene-…b81c",
      capabilities_revision: 3,
      created_at: iso(now - 48 * HOUR),
      updated_at: iso(now - 2 * HOUR),
    },
    {
      id: fixtureId("upstream", 2),
      name: "Lyra 演示上游",
      kind: "api_key",
      base_url: "https://upstream-lyra-demo-scene.invalid/v1",
      auth_style: "bearer",
      enabled: true,
      egress_proxy_id: null,
      connect_timeout_ms: 5000,
      first_byte_timeout_ms: 30000,
      idle_timeout_ms: 60000,
      models: [
        {
          upstream_model_id: "atlas-1",
          model_id: "demo-scene-atlas",
          enabled: true,
        },
        {
          upstream_model_id: "atlas-mini-1",
          model_id: "demo-scene-atlas-mini",
          enabled: true,
        },
      ],
      api_key_hint: "sk-demo-scene-…9c1d",
      capabilities_revision: 2,
      created_at: iso(now - 36 * HOUR),
      updated_at: iso(now - 1 * HOUR),
    },
  ];
}

function buildPolicies(upstreams: Upstream[], now: number): UpstreamPolicy[] {
  return upstreams.map((upstream, index) => ({
    upstream_id: upstream.id,
    default_action: index === 1 ? "deny" : "allow",
    allow_patterns: index === 1 ? [] : ["atlas*"],
    deny_patterns: index === 1 ? ["*preview*"] : [],
    updated_at: iso(now - 6 * HOUR),
  }));
}

function buildProxySubscriptions(
  now: number,
  variant: ShareState["data"],
  preset: ProxyPresetData,
): ProxySubscription[] {
  // 计划任务是全局单例；订阅行只投影它的 cron/interval，绝不各自保存频率。
  const cron = DEFAULT_GLOBAL_CRON;
  const interval = cronApproxSeconds(cron);
  let rows: ProxySubscription[] = [
    {
      id: fixtureId("subscription", 0),
      name: "demo-scene-xp-main",
      url: "https://xp-demo-scene.invalid/••••••",
      has_url: true,
      interval_seconds: interval,
      cron_expression: cron,
      enabled: true,
      last_refresh_at: iso(now - 10 * MINUTE),
      last_success_at: iso(now - 10 * MINUTE),
      last_error: null,
      consecutive_failures: 0,
      next_run_at: iso(nextDemoCronAt(cron, new Date(now)).getTime()),
      node_count: 3,
      created_at: iso(now - 60 * HOUR),
      updated_at: iso(now - 10 * MINUTE),
    },
    {
      id: fixtureId("subscription", 1),
      name: "demo-scene-xp-backup",
      url: "https://backup-demo-scene.invalid/••••••",
      has_url: true,
      interval_seconds: interval,
      cron_expression: cron,
      enabled: false,
      last_refresh_at: iso(now - 2 * HOUR),
      last_success_at: null,
      last_error: "proxy_subscription_fetch_timeout",
      consecutive_failures: 3,
      next_run_at: null,
      node_count: 0,
      created_at: iso(now - 30 * HOUR),
      updated_at: iso(now - 2 * HOUR),
    },
  ];
  switch (preset) {
    case "empty":
    case "manual-only":
      rows = [];
      break;
    case "subscriptions-only":
      rows = rows.map((row) => ({
        ...row,
        last_refresh_at: null,
        last_success_at: null,
        last_error: null,
        consecutive_failures: 0,
        node_count: 0,
      }));
      break;
    case "failures":
      rows = rows.map((row, index) => ({
        ...row,
        last_success_at: index === 0 ? null : row.last_success_at,
        last_error: "proxy_subscription_fetch_timeout",
        consecutive_failures: index === 0 ? 4 : 3,
        next_run_at: row.enabled
          ? iso(
              nextDemoCronAt(
                row.cron_expression !== "" ? row.cron_expression : "0 * * * *",
                new Date(now),
              ).getTime(),
            )
          : null,
      }));
      break;
    case "all-disabled":
      rows = rows.map((row) => ({ ...row, enabled: false, next_run_at: null }));
      break;
    default:
      break;
  }
  return variant === "sparse" ? rows.slice(0, 1) : rows;
}

function buildProxyRuns(
  now: number,
  preset: ProxyPresetData,
): Record<string, ProxySubscriptionRun[]> {
  if (preset === "empty" || preset === "manual-only" || preset === "subscriptions-only") return {};
  const taskKey = () => "proxy.subscription.refresh";
  const runs: Record<string, ProxySubscriptionRun[]> = {
    [fixtureId("subscription", 0)]: [
      {
        id: fixtureId("run", 0),
        task_key: taskKey(),
        trigger: "scheduled",
        status: "succeeded",
        started_at: iso(now - 10 * MINUTE),
        finished_at: iso(now - 10 * MINUTE + 1300),
        summary: { Discovered: 3, Added: 0, Updated: 1, Missing: 0, Rejected: 0 },
        error: null,
      },
      {
        id: fixtureId("run", 1),
        task_key: taskKey(),
        trigger: "manual",
        status: "failed",
        started_at: iso(now - 70 * MINUTE),
        finished_at: iso(now - 70 * MINUTE + 10000),
        summary: {},
        error: "proxy_subscription_fetch_timeout",
      },
      {
        id: fixtureId("run", 2),
        task_key: taskKey(),
        trigger: "scheduled",
        status: "succeeded",
        started_at: iso(now - 2 * HOUR),
        finished_at: iso(now - 2 * HOUR + 900),
        summary: { Discovered: 4, Added: 1, Updated: 2, Missing: 1, Rejected: 0 },
        error: null,
      },
    ],
    [fixtureId("subscription", 1)]: [
      {
        id: fixtureId("run", 3),
        task_key: taskKey(),
        trigger: "scheduled",
        status: "failed",
        started_at: iso(now - 2 * HOUR),
        finished_at: iso(now - 2 * HOUR + 10000),
        summary: {},
        error: "proxy_subscription_fetch_timeout",
      },
    ],
  };
  if (preset === "failures") {
    // 失败预设的订阅从未成功过（last_success_at 为 null），运行历史不得
    // 反过来包含成功批次，否则详情页会与投影矛盾。
    runs[fixtureId("subscription", 0)] = runs[fixtureId("subscription", 0)].map((run) => ({
      ...run,
      status: "failed" as const,
      summary: {},
      error: "proxy_subscription_fetch_timeout",
      finished_at: new Date(Date.parse(run.started_at) + 10_000).toISOString(),
    }));
  }
  return runs;
}

function buildTaskRuns(
  bySubscription: Record<string, ProxySubscriptionRun[]>,
): ProxySubscriptionRun[] {
  return Object.values(bySubscription)
    .flat()
    .map((run) => ({ ...run, task_key: "proxy.subscription.refresh" }))
    .sort((a, b) => b.started_at.localeCompare(a.started_at));
}

export function nextDemoCronAt(expression: string, from: Date = new Date()): Date {
  const d = new Date(from);
  d.setUTCSeconds(0, 0);
  const minute = d.getUTCMinutes();
  const hour = d.getUTCHours();
  const advanceMinutes = (step: number) => {
    const nextMinute = Math.floor(minute / step) * step + step;
    d.setUTCMinutes(0, 0, 0);
    if (nextMinute >= 60) d.setUTCHours(d.getUTCHours() + 1);
    else d.setUTCMinutes(nextMinute, 0, 0);
    return d;
  };
  switch (expression) {
    case "*/5 * * * *":
      return advanceMinutes(5);
    case "*/15 * * * *":
      return advanceMinutes(15);
    case "*/30 * * * *":
      return advanceMinutes(30);
    case "0 * * * *":
      d.setUTCHours(hour + 1, 0, 0, 0);
      return d;
    case "0 */6 * * *":
      d.setUTCHours(Math.floor(hour / 6) * 6 + 6, 0, 0, 0);
      return d;
    case "0 3 * * *":
      d.setUTCHours(3, 0, 0, 0);
      if (d <= from) d.setUTCDate(d.getUTCDate() + 1);
      return d;
    case "0 0 * * *":
      d.setUTCHours(0, 0, 0, 0);
      if (d <= from) d.setUTCDate(d.getUTCDate() + 1);
      return d;
    case "0 0 * * 0": {
      d.setUTCHours(0, 0, 0, 0);
      const days = (7 - d.getUTCDay()) % 7 || 7;
      d.setUTCDate(d.getUTCDate() + days);
      return d;
    }
    default:
      return new Date(from.getTime() + cronApproxSeconds(expression) * 1000);
  }
}

export function buildScheduledTasks(
  subscriptions: ProxySubscription[],
  cron: string = DEFAULT_GLOBAL_CRON,
): ScheduledTask[] {
  // 全局任务只投影启用中的订阅：停用行保留的历史失败属于该订阅，不得把
  // 整个任务改写成 failed。
  const enabled = subscriptions.filter((subscription) => subscription.enabled);
  const latest = [...enabled]
    .sort((a, b) =>
      (a.last_refresh_at ?? a.last_success_at ?? "").localeCompare(
        b.last_refresh_at ?? b.last_success_at ?? "",
      ),
    )
    .at(-1);
  const lastError = enabled.find((subscription) => subscription.last_error)?.last_error ?? null;
  const consecutive = Math.max(
    0,
    ...enabled.map((subscription) => subscription.consecutive_failures),
  );
  const createdAt = subscriptions[0]?.created_at ?? new Date().toISOString();
  return [
    {
      key: "proxy.subscription.refresh",
      kind: "proxy.subscription.refresh",
      subject_id: null,
      interval_seconds: cronApproxSeconds(cron),
      cron_expression: cron,
      enabled: true,
      next_run_at: iso(nextDemoCronAt(cron).getTime()),
      lease_until: null,
      last_started_at: latest?.last_refresh_at ?? null,
      last_finished_at: latest?.last_refresh_at ?? null,
      last_status: lastError ? "failed" : latest?.last_success_at ? "succeeded" : null,
      last_error: lastError,
      consecutive_failures: consecutive,
      created_at: createdAt,
      updated_at: latest?.updated_at ?? createdAt,
    },
  ];
}

/** The global task row owns the cadence; subscription rows only project it. */
export function globalCron(state: DemoState): string {
  return state.scheduledTasks[0]?.cron_expression || DEFAULT_GLOBAL_CRON;
}

function buildProxySubscriptionURLs(): Record<string, string> {
  return {
    [fixtureId("subscription", 0)]:
      "https://xp-demo-scene.invalid/api/subscribe?token=demo-scene-main",
    [fixtureId("subscription", 1)]:
      "https://backup-demo-scene.invalid/api/subscribe?token=demo-scene-backup",
  };
}

function filterProxySubscriptionURLs(
  subscriptions: DemoState["proxySubscriptions"],
): Record<string, string> {
  const live = new Set(subscriptions.map((row) => row.id));
  return Object.fromEntries(
    Object.entries(buildProxySubscriptionURLs()).filter(([id]) => live.has(id)),
  );
}

// 每条 fixture 覆盖一种可审阅的运行态：就绪、降级（绑定但不可用）、停用、
// 订阅节点（只读连接字段）与 missing 节点。
function buildEgressProxies(
  now: number,
  variant: ShareState["data"],
  preset: ProxyPresetData,
): EgressProxy[] {
  let rows: EgressProxy[] = [
    {
      id: fixtureId("egress", 0),
      name: "demo-scene-office-proxy",
      source: "manual",
      subscription_id: null,
      source_name: null,
      source_state: "active",
      last_seen_at: null,
      protocol: "socks5",
      server: `proxy-${fixturePrefix}.invalid`,
      port: 1080,
      transport: { network: "tcp" },
      tls: { mode: "none" },
      enabled: true,
      effective_enabled: true,
      runtime_state: "ready",
      swap_phase: null,
      inbound_port: 15001,
      last_error: null,
      has_credentials: true,
      created_at: iso(now - 80 * HOUR),
      updated_at: iso(now - 4 * HOUR),
    },
    {
      id: fixtureId("egress", 1),
      name: "demo-scene-vless-proxy",
      source: "manual",
      subscription_id: null,
      source_name: null,
      source_state: "active",
      last_seen_at: null,
      protocol: "vless",
      server: `edge-${fixturePrefix}.invalid`,
      port: 443,
      transport: { network: "ws", path: "/ray" },
      tls: { mode: "tls", server_name: `edge-${fixturePrefix}.invalid` },
      enabled: true,
      effective_enabled: false,
      runtime_state: "degraded",
      swap_phase: null,
      inbound_port: 15002,
      last_error: "Xray 入站与期望状态不一致，对账未修复",
      has_credentials: true,
      created_at: iso(now - 50 * HOUR),
      updated_at: iso(now - 25 * MINUTE),
    },
    {
      id: fixtureId("egress", 2),
      name: "demo-scene-spare-proxy",
      source: "manual",
      subscription_id: null,
      source_name: null,
      source_state: "active",
      last_seen_at: null,
      protocol: "http",
      server: `spare-${fixturePrefix}.invalid`,
      port: 3128,
      transport: { network: "tcp" },
      tls: { mode: "none" },
      enabled: false,
      effective_enabled: false,
      runtime_state: "disabled",
      swap_phase: null,
      inbound_port: null,
      last_error: null,
      has_credentials: false,
      created_at: iso(now - 20 * HOUR),
      updated_at: iso(now - 90 * MINUTE),
    },
    {
      id: fixtureId("egress", 3),
      name: "demo-scene-xp-main / demo-scene-tokyo",
      source: "subscription",
      subscription_id: fixtureId("subscription", 0),
      source_name: "demo-scene-tokyo",
      source_state: "active",
      last_seen_at: iso(now - 10 * MINUTE),
      protocol: "vless",
      server: `xp-${fixturePrefix}.invalid`,
      port: 443,
      transport: {
        network: "xhttp",
        path: "/xhttp",
        mode: "auto",
        extra: { xmux: { "max-connections": 0 } },
      },
      tls: {
        mode: "reality",
        server_name: `xp-${fixturePrefix}.invalid`,
        public_key: "demo-scene-public-key",
        short_id: "demo",
        alpn: ["h2"],
      },
      enabled: false,
      effective_enabled: false,
      runtime_state: "disabled",
      swap_phase: null,
      inbound_port: null,
      last_error: null,
      has_credentials: true,
      created_at: iso(now - 60 * HOUR),
      updated_at: iso(now - 10 * MINUTE),
    },
    {
      id: fixtureId("egress", 4),
      name: "demo-scene-xp-main / demo-scene-hongkong",
      source: "subscription",
      subscription_id: fixtureId("subscription", 0),
      source_name: "demo-scene-hongkong",
      source_state: "active",
      last_seen_at: iso(now - 10 * MINUTE),
      protocol: "vless",
      server: `xp-hk-${fixturePrefix}.invalid`,
      port: 443,
      transport: { network: "ws", path: "/ray" },
      tls: { mode: "tls", server_name: `xp-hk-${fixturePrefix}.invalid` },
      enabled: true,
      effective_enabled: true,
      runtime_state: "ready",
      swap_phase: null,
      inbound_port: 15004,
      last_error: null,
      has_credentials: true,
      created_at: iso(now - 60 * HOUR),
      updated_at: iso(now - 10 * MINUTE),
    },
    {
      id: fixtureId("egress", 5),
      name: "demo-scene-xp-main / demo-scene-osaka",
      source: "subscription",
      subscription_id: fixtureId("subscription", 0),
      source_name: "demo-scene-osaka",
      source_state: "missing",
      last_seen_at: iso(now - 2 * HOUR),
      protocol: "vless",
      server: `xp-osaka-${fixturePrefix}.invalid`,
      port: 443,
      transport: { network: "tcp" },
      tls: { mode: "none" },
      enabled: false,
      effective_enabled: false,
      runtime_state: "disabled",
      swap_phase: null,
      inbound_port: null,
      last_error: null,
      has_credentials: false,
      created_at: iso(now - 60 * HOUR),
      updated_at: iso(now - 2 * HOUR),
    },
  ];
  switch (preset) {
    case "empty":
    case "subscriptions-only":
      rows = [];
      break;
    case "manual-only":
      rows = rows.filter((row) => row.source === "manual");
      break;
    case "failures":
      rows = rows.filter(
        (row) =>
          row.runtime_state === "degraded" || row.source_state === "missing" || row.last_error,
      );
      break;
    case "all-disabled":
      rows = rows.map((row) => ({
        ...row,
        enabled: false,
        effective_enabled: false,
        runtime_state: "disabled",
        swap_phase: null,
      }));
      break;
    default:
      break;
  }
  return variant === "sparse" ? rows.slice(0, 3) : rows;
}

function buildKeys(now: number, variant: ShareState["data"]): DownstreamKey[] {
  const rows: DownstreamKey[] = [
    {
      id: fixtureId("key", 0),
      name: "demo-scene-cli",
      key_prefix: "tne_demo_scene_cli_9f3a",
      enabled: true,
      allowed_models: ["*"],
      max_inflight: 64,
      created_at: iso(now - 30 * HOUR),
      last_used_at: iso(now - 12 * MINUTE),
    },
    {
      id: fixtureId("key", 1),
      name: "demo-scene-review",
      key_prefix: "tne_demo_scene_rev_b81c",
      enabled: false,
      allowed_models: ["demo-scene-atlas-mini"],
      max_inflight: 8,
      created_at: iso(now - 20 * HOUR),
      last_used_at: null,
    },
  ];
  return variant === "sparse" ? rows.slice(0, 1) : rows;
}

function buildSystemAPIKeys(now: number, variant: ShareState["data"]): SystemAPIKey[] {
  const rows: SystemAPIKey[] = [
    {
      id: fixtureId("system-api-key", 0),
      name: "demo-scene-hub-companion",
      scopes: ["upstreams:write", "upstreams:read", "models:fetch"],
      created_at: iso(now - 30 * HOUR),
      last_used_at: iso(now - 2 * HOUR),
      revoked_at: null,
    },
    {
      id: fixtureId("system-api-key", 1),
      name: "demo-scene-retired",
      scopes: ["upstreams:read"],
      created_at: iso(now - 96 * HOUR),
      last_used_at: null,
      revoked_at: iso(now - 24 * HOUR),
    },
  ];
  return variant === "sparse" ? rows.slice(0, 1) : rows;
}

function buildRequests(now: number, variant: ShareState["data"]): RequestSummary[] {
  const midnight = new Date(now).setHours(0, 0, 0, 0);
  const start = Math.max(midnight, now - 6 * HOUR);
  const span = Math.max(now - start, 5 * MINUTE);
  const count = variant === "sparse" ? 6 : 24;
  const models = ["demo-scene-atlas", "demo-scene-atlas-mini"];
  const upstreams = [fixtureId("upstream", 0), fixtureId("upstream", 1)];
  // 用量事实保留产生终态那次尝试的出站档案，与上游绑定一致。
  const egressProxies = [fixtureId("egress", 0), fixtureId("egress", 1)];
  return Array.from({ length: count }, (_, index) => {
    const at = now - Math.round((span * (index + 1)) / (count + 1));
    const failed = index % 4 === 2;
    const limited = index % 7 === 3;
    const httpStatus = failed ? 503 : limited ? 429 : 200;
    const outcome = failed ? "upstream_error" : limited ? "upstream_error" : "success";
    const totalTokens = failed ? null : 480 + index * 73;
    return {
      event_id: fixtureId("event", index),
      request_id: fixtureId("request", index),
      occurred_at: iso(at),
      endpoint: index % 3 === 0 ? "/v1/responses" : "/v1/chat/completions",
      requested_model: models[index % models.length],
      upstream_model: models[index % models.length].replace("demo-scene-", ""),
      upstream_id: upstreams[index % upstreams.length],
      egress_mode: "proxy",
      egress_proxy_id: egressProxies[index % egressProxies.length],
      stream: index % 2 === 0,
      http_status: httpStatus,
      outcome,
      attempt_count: failed ? 3 : limited ? 2 : 1,
      ttft_ms: failed ? null : 120 + index * 9,
      duration_ms: failed ? 2100 : 620 + index * 41,
      total_tokens: totalTokens,
      cost_usd: totalTokens === null ? null : Number((totalTokens * 0.000004).toFixed(6)),
    };
  });
}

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

function buildCores(now: number, scene: SceneId, preset = "default"): CoresSnapshot {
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

function buildAuthSettings(now: number): AuthSettings {
  return {
    revision: 4,
    oidc_enabled: false,
    issuer_url: null,
    client_id: null,
    client_secret_configured: false,
    scopes: ["openid", "profile", "email"],
    binding: null,
    local_login_enabled: true,
    session_ttl_hours: 720,
    effective_source: {
      oidc_enabled: "default",
      issuer_url: "default",
      client_id: "default",
      client_secret: "default",
      scopes: "default",
      local_login_enabled: "database",
      session_ttl_hours: "database",
    },
    updated_at: iso(now - 24 * HOUR),
    updated_by: `${fixturePrefix}-operator`,
  };
}

function buildVersion(now: number): RuntimeVersion {
  return {
    version: "0.0.0-demo",
    commit: `${fixturePrefix}-build`,
    built_at: iso(now),
  };
}

function buildFeatures(): Feature[] {
  return [
    {
      key: "prices.sync",
      name: "价格同步",
      description: "从受控价格源获取报价，审核差异并应用到全局或上游价格档案。",
      lifecycle: "standard",
      control: { type: "toggle" },
      value: true,
      default_value: false,
      enabled: true,
      source: "database",
      revision: 1,
      default_enabled: false,
      local_surface: "/system/models#prices",
    },
    {
      key: "images.generate",
      name: "生图",
      description: "开放 OpenAI Images 端点并允许图像模型出现在 /v1/models。",
      lifecycle: "experimental",
      control: { type: "toggle" },
      value: false,
      default_value: false,
      enabled: false,
      source: "database",
      revision: 1,
      default_enabled: false,
      owner: "platform",
      exit_criteria: "生图连续稳定运行 30 天；删除该功能并让能力无条件开启。",
      remove_after: "2027-06-30",
    },
  ];
}

export function buildFixtures(now: number, scene: SceneId, share: ShareState, preset: string) {
  const upstreams = scene === "upstreams-new" ? [] : buildUpstreams(now, share.data);
  const cores = buildCores(now, scene, preset);
  const proxyData = presetFor(scene, preset).proxyData ?? "full";
  const proxySubscriptions = buildProxySubscriptions(now, share.data, proxyData);
  const egressProxies = buildEgressProxies(now, share.data, proxyData);
  for (const subscription of proxySubscriptions) {
    subscription.node_count = egressProxies.filter(
      (proxy) => proxy.subscription_id === subscription.id,
    ).length;
  }
  const egressIds = new Set(egressProxies.map((proxy) => proxy.id));
  for (const upstream of upstreams) {
    if (upstream.egress_proxy_id && !egressIds.has(upstream.egress_proxy_id)) {
      upstream.egress_proxy_id = null;
    }
  }
  return {
    version: buildVersion(now),
    authConfig: {
      local_login_enabled: true,
      oidc_enabled: false,
      oidc_login_available: false,
    } satisfies AuthConfig,
    authSettings: buildAuthSettings(now),
    features: buildFeatures(),
    dataPlane: {
      stream_usage_injection: true,
      default_request_compression_algorithm: "identity",
      default_request_compression_level: "balanced",
    } satisfies DemoState["dataPlane"],
    models: buildModels(now, share.data),
    upstreams,
    egressProxies,
    egressCredentialTokens: {},
    proxySubscriptions,
    scheduledTasks: buildScheduledTasks(proxySubscriptions, DEFAULT_GLOBAL_CRON),
    proxySubscriptionURLs: filterProxySubscriptionURLs(proxySubscriptions),
    proxyRuns: buildProxyRuns(now, proxyData),
    scheduledTaskRuns: buildTaskRuns(buildProxyRuns(now, proxyData)),
    policies: buildPolicies(upstreams, now),
    keys: buildKeys(now, share.data),
    systemAPIKeys: buildSystemAPIKeys(now, share.data),
    cores,
    spool: buildSpool(cores.instances),
    requests: buildRequests(now, share.data),
  };
}
