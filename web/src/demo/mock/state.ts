import type { Deployment, Instance, Spool, Version } from "../../features/cores/api";
import type { CreatedKey, DownstreamKey, KeyInput } from "../../features/keys/api";
import type { Model, ModelInput, ModelUpdateInput } from "../../features/models/api";
import type {
  ProxyImportEntry,
  ProxyImportView,
  ProxySubscription,
  ProxySubscriptionInput,
  ProxySubscriptionRun,
} from "../../features/proxy/api";
import type { RequestSummary } from "../../features/requests/api";
import { cronApproxSeconds } from "../../features/schedule/cron";
import type {
  CreatedSystemAPIKey,
  SystemAPIKey,
  SystemAPIKeyInput,
} from "../../features/system-api-keys/api";
import type { ScheduledTask } from "../../features/tasks/api";
import type {
  EgressProxy,
  EgressProxyInput,
  EgressProxyTestResult,
  EgressTLSOptions,
  EgressTransportOptions,
  Upstream,
  UpstreamInput,
  UpstreamUpdate,
} from "../../features/upstreams/api";
import type {
  AdminUser,
  AuthConfig,
  AuthSettings,
  Billing,
  Feature,
  PriceTimeline,
  RecalcBatch,
  RuntimeVersion,
  UpstreamPolicy,
} from "../../lib/api";
import type { RequestCompressionAlgorithm, RequestCompressionLevel } from "../../lib/compression";
import { defaultPreset, type ProxyPresetData, presetFor, type SceneId } from "../scenes";
import { defaultShareState, type PersonaId, type ShareState } from "../share-state";

/**
 * Every fixture identifier carries this prefix so the production bundle can be
 * grepped for demo data (REQ-DEMO-009). The `?demo=` value stays unprefixed.
 */
export const fixturePrefix = "demo-scene";

const HOUR = 3_600_000;
const MINUTE = 60_000;

export function fixtureId(kind: string, index?: number): string {
  return `${fixturePrefix}-${kind}${index === undefined ? "" : `-${index + 1}`}`;
}

/** The single scheduler cadence every subscription row projects. */
const DEFAULT_GLOBAL_CRON = "0 * * * *";

/** Create-time ids start above the seeded index range so they never collide. */
const FIXTURE_SEQUENCE_START = 100;

export interface MutationRecord {
  at: string;
  method: string;
  path: string;
  label: string;
}

export interface CoresSnapshot {
  versions: Version[];
  instances: Instance[];
  deployments: Deployment[];
}

export interface DemoState {
  scene: SceneId;
  preset: string;
  share: ShareState;
  /** Session gate: only the `session-expired` scene boots closed. */
  authenticated: boolean;
  admin: AdminUser;
  version: RuntimeVersion;
  authConfig: AuthConfig;
  authSettings: AuthSettings;
  features: Feature[];
  dataPlane: {
    stream_usage_injection: boolean;
    default_request_compression_algorithm: RequestCompressionAlgorithm;
    default_request_compression_level: RequestCompressionLevel;
  };
  models: Model[];
  upstreams: Upstream[];
  egressProxies: EgressProxy[];
  /** 每个档案的凭据身份令牌；明文从不进入列表投影。 */
  egressCredentialTokens: Record<string, unknown>;
  proxySubscriptions: ProxySubscription[];
  /** Full URLs stay in memory; the list projection is domain-masked. */
  proxySubscriptionURLs: Record<string, string>;
  proxyRuns: Record<string, ProxySubscriptionRun[]>;
  scheduledTasks: ScheduledTask[];
  scheduledTaskRuns: ProxySubscriptionRun[];
  policies: UpstreamPolicy[];
  keys: DownstreamKey[];
  systemAPIKeys: SystemAPIKey[];
  cores: CoresSnapshot;
  spool: Spool[];
  requests: RequestSummary[];
  timelines: Record<string, PriceTimeline>;
  recalcBatches: RecalcBatch[];
  mutations: MutationRecord[];
  bootAt: number;
  /** Monotonic counter behind create-time ids: a delete never frees an id. */
  nextFixtureSequence: number;
  /** Incremented whenever fixture data is rebuilt; affinity mock memory resets with it. */
  dataVersion: number;
}

function nextFixtureId(state: DemoState, kind: string): string {
  state.nextFixtureSequence += 1;
  return `${fixturePrefix}-${kind}-${state.nextFixtureSequence}`;
}

function iso(at: number): string {
  return new Date(at).toISOString();
}

function usd(input: number, output: number): Billing {
  return {
    input_usd_per_mtok: input,
    cached_input_usd_per_mtok: Number((input / 10).toFixed(2)),
    output_usd_per_mtok: output,
  };
}

function adminUser(persona: PersonaId): AdminUser {
  return { id: `${fixturePrefix}-admin-${persona}`, username: `${fixturePrefix}-${persona}` };
}

export function personaUsername(persona: PersonaId): string {
  return adminUser(persona).username;
}

function buildModels(now: number, variant: ShareState["data"]): Model[] {
  const timelineStart = Math.floor((now - 72 * HOUR) / HOUR) * HOUR;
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
      revision_created_at: iso(timelineStart),
      updated_at: iso(now - 3 * HOUR),
      pricing_version: 1,
      effective_from: iso(timelineStart),
      next_change_at: null,
      segment_count: 1,
    },
    timeline_version: 1,
    next_change: null,
    pricing_gap: false,
    current_price: {
      valid_from: iso(timelineStart),
      valid_to: null,
      price_revision_id: `${fixturePrefix}-price-revision-${modelId}`,
      source: "manual",
      source_id: null,
      locked: false,
      ...prices,
    },
    created_at: iso(timelineStart),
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

function nextDemoCronAt(expression: string, from: Date = new Date()): Date {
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

function buildScheduledTasks(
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
function globalCron(state: DemoState): string {
  return state.scheduledTasks[0]?.cron_expression || DEFAULT_GLOBAL_CRON;
}

function syncScheduledTasks(state: DemoState, cron: string = globalCron(state)): void {
  state.scheduledTasks = buildScheduledTasks(state.proxySubscriptions, cron);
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

export function createSystemAPIKey(
  state: DemoState,
  input: SystemAPIKeyInput,
): CreatedSystemAPIKey {
  const row: SystemAPIKey = {
    id: `${fixturePrefix}-system-api-key-${Date.now()}`,
    name: input.name,
    scopes: input.scopes,
    created_at: new Date().toISOString(),
    last_used_at: null,
    revoked_at: null,
  };
  state.systemAPIKeys = [row, ...state.systemAPIKeys];
  return { ...row, key: `tn_demo_${Date.now().toString(36)}_only_once` };
}

export function revokeSystemAPIKey(state: DemoState, id: string): boolean {
  const row = state.systemAPIKeys.find((item) => item.id === id);
  if (!row) return false;
  row.revoked_at = new Date().toISOString();
  return true;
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

function buildVersions(): Version[] {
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
      protocol_version: 1,
      config_schema_min: 1,
      config_schema_max: 1,
      state: "registered",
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
    inflight: 12 - index * 5,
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

function buildCores(now: number, scene: SceneId): CoresSnapshot {
  const versions = buildVersions();
  const instances = [
    runningInstance(now, 0, "1.2.0", scene === "cores" ? 50 : 90),
    runningInstance(now, 1, "1.3.0", scene === "cores" ? 50 : 10),
    stoppedInstance(now),
  ];
  const deployments: Deployment[] =
    scene === "cores"
      ? [
          {
            id: fixtureId("deployment", 0),
            from_version: "1.2.0",
            to_version: "1.3.0",
            state: "shifting",
            target_weights: { [instances[0].id]: 50, [instances[1].id]: 50 },
            next_weights: { [instances[0].id]: 0, [instances[1].id]: 100 },
            auto_advance: false,
            updated_at: iso(now - 6 * MINUTE),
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

function buildSpool(instances: Instance[]): Spool[] {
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

function buildFixtures(now: number, scene: SceneId, share: ShareState, preset: string) {
  const upstreams = scene === "upstreams-new" ? [] : buildUpstreams(now, share.data);
  const cores = buildCores(now, scene);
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
    timelines: {},
    recalcBatches: [],
  };
}

export function createDemoState(
  scene: SceneId,
  preset: string = defaultPreset(scene),
  share: ShareState = defaultShareState,
): DemoState {
  const bootAt = Date.now();
  return {
    scene,
    preset,
    share: { ...share },
    // Session state belongs to the runtime, not to the fixture rebuild; a
    // rebuild after logout must not silently sign the demo back in.
    authenticated: scene !== "session-expired",
    admin: adminUser(share.persona),
    mutations: [],
    bootAt,
    nextFixtureSequence: FIXTURE_SEQUENCE_START,
    dataVersion: 0,
    ...buildFixtures(bootAt, scene, share, preset),
  };
}

/** Regenerate fixture data in place, keeping the scene, session and mutation list. */
export function rebuildDemoData(state: DemoState): void {
  const dataVersion = state.dataVersion + 1;
  Object.assign(state, buildFixtures(Date.now(), state.scene, state.share, state.preset));
  state.dataVersion = dataVersion;
  state.admin = adminUser(state.share.persona);
}

export function recordMutation(
  state: DemoState,
  method: string,
  path: string,
  label: string,
): void {
  state.mutations = [
    { at: new Date().toISOString(), method, path, label },
    ...state.mutations,
  ].slice(0, 12);
}

function secrets(): string {
  const value = new Uint8Array(12);
  crypto.getRandomValues(value);
  return Array.from(value, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function setFeature(
  state: DemoState,
  key: string,
  value: boolean | string | number,
  expectedRevision: number,
): { feature?: Feature; conflict: boolean } {
  const current = state.features.find((feature) => feature.key === key);
  if (!current || current.revision !== expectedRevision) return { conflict: true };
  const next: Feature = {
    ...current,
    value,
    enabled: current.control.type === "toggle" ? value === true : current.enabled,
    source: "database",
    revision: current.revision + 1,
  };
  state.features = state.features.map((feature) => (feature.key === key ? next : feature));
  return { feature: next, conflict: false };
}

function mergeBilling(current: Billing, patch?: Partial<Billing>): Billing {
  return patch ? { ...current, ...patch } : current;
}

export function createModel(state: DemoState, input: ModelInput): Model {
  const at = Date.now();
  const now = new Date(at).toISOString();
  const start = new Date(at);
  start.setMinutes(0, 0, 0);
  const validFrom = start.toISOString();
  const revision = `${fixturePrefix}-price-revision-${input.model_id}`;
  const model: Model = {
    ...input,
    created_at: now,
    updated_at: now,
    timeline_version: 1,
    next_change: null,
    pricing_gap: false,
    billing_state: {
      source: "manual",
      source_id: null,
      locked: false,
      price_revision_id: revision,
      revision_created_at: validFrom,
      updated_at: now,
      pricing_version: 1,
      effective_from: validFrom,
      next_change_at: null,
      segment_count: 1,
    },
    current_price: {
      valid_from: validFrom,
      valid_to: null,
      price_revision_id: revision,
      source: "manual",
      source_id: null,
      locked: false,
      ...input.billing,
    },
  };
  const retained = state.timelines[input.model_id];
  if (retained && model.current_price) {
    const revision = nextFixtureId(state, "price-revision");
    const current = { ...model.current_price, price_revision_id: revision };
    const cutoff = Date.parse(validFrom);
    const segments = retained.segments
      .filter((segment) => Date.parse(segment.valid_from) < cutoff)
      .map((segment) => {
        const end = segment.valid_to ? Date.parse(segment.valid_to) : Number.POSITIVE_INFINITY;
        return end > cutoff ? { ...segment, valid_to: validFrom } : segment;
      });
    const timeline = {
      ...retained,
      version: retained.version + 1,
      pricing_version: retained.pricing_version + 1,
      segments: [...segments, current],
      current,
      next_change: null,
      pricing_gap: false,
    };
    state.timelines[input.model_id] = timeline;
    model.timeline_version = timeline.version;
    model.current_price = current;
    model.pricing_gap = false;
    model.next_change = null;
    if (model.billing_state) {
      model.billing_state = {
        ...model.billing_state,
        price_revision_id: revision,
        revision_created_at: validFrom,
        pricing_version: timeline.pricing_version,
        segment_count: timeline.segments.length,
      };
    }
  }
  state.models = [...state.models, model];
  return model;
}

export function updateModel(
  state: DemoState,
  id: string,
  patch: ModelUpdateInput,
): Model | undefined {
  const current = state.models.find((model) => model.model_id === id);
  if (!current) return undefined;
  const { billing_locked: _locked, confirm_locked: _confirm, ...fields } = patch;
  const next: Model = {
    ...current,
    ...fields,
    billing: mergeBilling(current.billing, patch.billing),
    updated_at: new Date().toISOString(),
  };
  state.models = state.models.map((model) => (model.model_id === id ? next : model));
  return next;
}

export function modelReferences(state: DemoState, id: string): number {
  return state.upstreams.reduce(
    (count, upstream) =>
      count + upstream.models.filter((capability) => capability.model_id === id).length,
    0,
  );
}

export function removeModel(state: DemoState, id: string): boolean {
  const model = state.models.find((row) => row.model_id === id);
  if (!model) return false;
  if (!state.timelines[id]) {
    const current = model.current_price ?? null;
    state.timelines[id] = {
      id: `${fixturePrefix}-timeline-${id}`,
      model_id: id,
      upstream_id: null,
      scope: "global",
      version: model.timeline_version ?? 1,
      pricing_version: model.billing_state?.pricing_version ?? 1,
      segments: current ? [current] : [],
      current,
      next_change: model.next_change ?? null,
      pricing_gap: model.pricing_gap ?? !current,
    };
  }
  state.models = state.models.filter((model) => model.model_id !== id);
  // Timelines outlive their model so delayed usage and re-creation keep history.
  return true;
}

export function createUpstream(
  state: DemoState,
  input: UpstreamInput & { api_key: string },
): Upstream {
  const now = new Date().toISOString();
  const { api_key, ...fields } = input;
  const upstream: Upstream = {
    ...fields,
    id: nextFixtureId(state, "upstream"),
    // The typed secret is never stored or echoed; only a synthetic hint remains.
    api_key_hint: api_key ? `sk-demo-scene-…${secrets().slice(0, 4)}` : null,
    capabilities_revision: 1,
    created_at: now,
    updated_at: now,
  };
  state.upstreams = [...state.upstreams, upstream];
  ensureEgressInboundPort(state, upstream.egress_proxy_id);
  state.policies = [
    ...state.policies,
    {
      upstream_id: upstream.id,
      default_action: "deny",
      allow_patterns: [],
      deny_patterns: [],
      updated_at: now,
    },
  ];
  return upstream;
}

export function updateUpstream(
  state: DemoState,
  id: string,
  patch: UpstreamUpdate,
): Upstream | undefined {
  const current = state.upstreams.find((upstream) => upstream.id === id);
  if (!current) return undefined;
  const { api_key, ...fields } = patch;
  const next: Upstream = {
    ...current,
    ...fields,
    api_key_hint: api_key ? `sk-demo-scene-…${secrets().slice(0, 4)}` : current.api_key_hint,
    capabilities_revision: (current.capabilities_revision ?? 0) + 1,
    updated_at: new Date().toISOString(),
  };
  state.upstreams = state.upstreams.map((upstream) => (upstream.id === id ? next : upstream));
  ensureEgressInboundPort(state, next.egress_proxy_id);
  return next;
}

export function removeUpstream(state: DemoState, id: string): boolean {
  if (!state.upstreams.some((upstream) => upstream.id === id)) return false;
  state.upstreams = state.upstreams.filter((upstream) => upstream.id !== id);
  state.policies = state.policies.filter((policy) => policy.upstream_id !== id);
  return true;
}

function allocateInboundPort(state: DemoState): number {
  const used = new Set(
    state.egressProxies
      .map((proxy) => proxy.inbound_port)
      .filter((port): port is number => port !== null),
  );
  let port = 15001;
  while (used.has(port)) port += 1;
  return port;
}

/** 绑定上游也算首次使用：即使档案从未启用，也先为它保留入站端口。 */
function ensureEgressInboundPort(state: DemoState, id: string | null | undefined): void {
  if (!id) return;
  const proxy = state.egressProxies.find((row) => row.id === id);
  if (!proxy || proxy.inbound_port !== null) return;
  const port = allocateInboundPort(state);
  state.egressProxies = state.egressProxies.map((row) =>
    row.id === id ? { ...row, inbound_port: port } : row,
  );
}

function egressView(state: DemoState, id: string, input: EgressProxyInput): EgressProxy {
  const now = new Date().toISOString();
  const current = state.egressProxies.find((proxy) => proxy.id === id);
  // 运行态是对账结果，不是表单输入：编辑不清除 degraded，只有启停改变它。
  const created = current === undefined;
  const runtime = !input.enabled
    ? "disabled"
    : created || !current.enabled
      ? "pending"
      : current.runtime_state;
  return {
    id,
    name: input.name,
    source: current?.source ?? "manual",
    subscription_id: current?.subscription_id ?? null,
    source_name: current?.source_name ?? null,
    source_state: current?.source_state ?? "active",
    last_seen_at: current?.last_seen_at ?? null,
    protocol: input.protocol,
    server: input.server,
    port: input.port,
    transport: input.transport ?? current?.transport ?? {},
    tls: input.tls ?? current?.tls ?? {},
    enabled: input.enabled,
    effective_enabled: input.enabled && runtime === "ready",
    runtime_state: runtime,
    swap_phase: runtime === "swapping" ? (current?.swap_phase ?? null) : null,
    // 入站端口懒分配：首次启用才占用一个；停用后保留，避免重新启用时漂移。
    inbound_port: current?.inbound_port ?? (input.enabled ? allocateInboundPort(state) : null),
    last_error: runtime === "ready" ? null : (current?.last_error ?? null),
    // 只看是否提交过对象；模拟写入从不保存明文。
    has_credentials:
      input.credentials === undefined
        ? (current?.has_credentials ?? false)
        : input.credentials !== null,
    created_at: current?.created_at ?? now,
    updated_at: now,
  };
}

export function createEgressProxy(state: DemoState, input: EgressProxyInput): EgressProxy {
  const proxy = egressView(state, nextFixtureId(state, "egress"), input);
  state.egressProxies = [...state.egressProxies, proxy];
  state.egressCredentialTokens[proxy.id] = input.credentials ?? null;
  return proxy;
}

export function updateEgressProxy(
  state: DemoState,
  id: string,
  input: EgressProxyInput,
): EgressProxy | undefined {
  if (!state.egressProxies.some((proxy) => proxy.id === id)) return undefined;
  const proxy = egressView(state, id, input);
  state.egressProxies = state.egressProxies.map((row) => (row.id === id ? proxy : row));
  if (input.credentials !== undefined) state.egressCredentialTokens[id] = input.credentials;
  return proxy;
}

/** 被上游引用时删除失败：与真实 API 一样返回带字段路径的 409。 */
export function egressReferences(state: DemoState, id: string): Upstream[] {
  return state.upstreams.filter((upstream) => upstream.egress_proxy_id === id);
}

export function removeEgressProxy(state: DemoState, id: string): boolean {
  const removed = state.egressProxies.find((proxy) => proxy.id === id);
  if (!removed) return false;
  state.egressProxies = state.egressProxies.filter((proxy) => proxy.id !== id);
  delete state.egressCredentialTokens[id];
  if (removed.subscription_id) {
    const owner = removed.subscription_id;
    state.proxySubscriptions = state.proxySubscriptions.map((row) =>
      row.id === owner
        ? {
            ...row,
            node_count: state.egressProxies.filter((p) => p.subscription_id === owner).length,
          }
        : row,
    );
  }
  return true;
}

export function testEgressProxy(state: DemoState, id: string): EgressProxyTestResult | undefined {
  const proxy = state.egressProxies.find((row) => row.id === id);
  if (!proxy) return undefined;
  const available = proxy.enabled && proxy.effective_enabled;
  return {
    ok: available,
    status: available ? 204 : null,
    duration_ms: available ? 38 : 10000,
    error_class: available ? null : "proxy_handshake",
  };
}

function maskDemoURL(raw: string): string {
  try {
    const parsed = new URL(raw);
    return `${parsed.protocol}//${parsed.host}/••••••`;
  } catch {
    return "••••••";
  }
}

export function createProxySubscription(
  state: DemoState,
  input: ProxySubscriptionInput,
): ProxySubscription {
  const now = new Date().toISOString();
  const id = nextFixtureId(state, "subscription");
  const raw = input.url?.trim() ?? "";
  // 订阅输入不携带频率；读取全局任务的只读投影。
  const cron = globalCron(state);
  const interval = cronApproxSeconds(cron);
  const nextAt = nextDemoCronAt(cron).toISOString();
  const subscription: ProxySubscription = {
    id,
    name: input.name,
    url: raw ? maskDemoURL(raw) : "••••••",
    has_url: Boolean(raw),
    interval_seconds: interval,
    cron_expression: cron,
    enabled: input.enabled,
    last_refresh_at: null,
    last_success_at: null,
    last_error: null,
    consecutive_failures: 0,
    next_run_at: input.enabled ? nextAt : null,
    node_count: 0,
    created_at: now,
    updated_at: now,
  };
  state.proxySubscriptions = [...state.proxySubscriptions, subscription];
  if (raw) state.proxySubscriptionURLs[id] = raw;
  state.proxyRuns[subscription.id] = [];
  return subscription;
}

export function updateProxySubscription(
  state: DemoState,
  id: string,
  input: ProxySubscriptionInput,
): ProxySubscription | undefined {
  const current = state.proxySubscriptions.find((row) => row.id === id);
  if (!current) return undefined;
  const raw = input.url?.trim() ?? "";
  const cron = globalCron(state);
  const interval = cronApproxSeconds(cron);
  const nextAt = nextDemoCronAt(cron).toISOString();
  if (raw) state.proxySubscriptionURLs[id] = raw;
  const next: ProxySubscription = {
    ...current,
    name: input.name,
    url: raw ? maskDemoURL(raw) : current.url,
    // 空 URL 表示保留原 URL。
    has_url: raw ? true : current.has_url,
    interval_seconds: interval,
    cron_expression: cron,
    enabled: input.enabled,
    next_run_at: input.enabled ? nextAt : null,
    updated_at: new Date().toISOString(),
  };
  state.proxySubscriptions = state.proxySubscriptions.map((row) => (row.id === id ? next : row));
  return next;
}

export function updateDemoScheduledTaskSchedule(
  state: DemoState,
  key: string,
  cron: string,
): ScheduledTask | undefined {
  const task = state.scheduledTasks.find((row) => row.key === key);
  if (!task) return undefined;
  const interval = cronApproxSeconds(cron);
  const nextAt = nextDemoCronAt(cron).toISOString();
  state.proxySubscriptions = state.proxySubscriptions.map((row) => ({
    ...row,
    interval_seconds: interval,
    cron_expression: cron,
    next_run_at: row.enabled ? nextAt : null,
    updated_at: new Date().toISOString(),
  }));
  syncScheduledTasks(state, cron);
  return state.scheduledTasks.find((row) => row.key === key);
}

/** The execution-record page reads the global task run history. */
export function allScheduledTaskRuns(state: DemoState): ProxySubscriptionRun[] {
  return [...state.scheduledTaskRuns].sort((a, b) => b.started_at.localeCompare(a.started_at));
}

/** 有订阅节点被上游绑定时删除失败，与真实 API 的 409 一致。 */
export function proxySubscriptionBound(state: DemoState, id: string): boolean {
  return state.egressProxies.some(
    (proxy) => proxy.subscription_id === id && egressReferences(state, proxy.id).length > 0,
  );
}

export function removeProxySubscription(state: DemoState, id: string): boolean {
  if (!state.proxySubscriptions.some((row) => row.id === id)) return false;
  state.proxySubscriptions = state.proxySubscriptions.filter((row) => row.id !== id);
  for (const proxy of state.egressProxies.filter((row) => row.subscription_id === id)) {
    delete state.egressCredentialTokens[proxy.id];
  }
  state.egressProxies = state.egressProxies.filter((proxy) => proxy.subscription_id !== id);
  delete state.proxyRuns[id];
  delete state.proxySubscriptionURLs[id];
  syncScheduledTasks(state);
  return true;
}

export function refreshProxySubscription(
  state: DemoState,
  id: string,
): { run: ProxySubscriptionRun; subscription: ProxySubscription } | undefined {
  const current = state.proxySubscriptions.find((row) => row.id === id);
  if (!current) return undefined;
  const now = new Date();
  const reappeared = state.egressProxies.filter(
    (proxy) => proxy.subscription_id === id && proxy.source_state === "missing",
  );
  state.egressProxies = state.egressProxies.map((proxy) =>
    reappeared.some((row) => row.id === proxy.id)
      ? { ...proxy, source_state: "active", last_seen_at: now.toISOString() }
      : proxy,
  );
  const run: ProxySubscriptionRun = {
    id: nextFixtureId(state, "run"),
    task_key: "proxy.subscription.refresh",
    trigger: "manual",
    status: "succeeded",
    started_at: now.toISOString(),
    finished_at: new Date(now.getTime() + 1200).toISOString(),
    summary: {
      Discovered: current.node_count,
      Added: 0,
      Updated: 0,
      Missing: 0,
      Rejected: 0,
    },
    error: null,
  };
  const subscription: ProxySubscription = {
    ...current,
    last_refresh_at: run.started_at,
    last_success_at: run.started_at,
    last_error: null,
    consecutive_failures: 0,
    next_run_at: current.next_run_at ?? null,
    updated_at: run.started_at,
  };
  state.proxySubscriptions = state.proxySubscriptions.map((row) =>
    row.id === id ? subscription : row,
  );
  state.proxyRuns[id] = [run, ...(state.proxyRuns[id] ?? [])].slice(0, 20);
  state.scheduledTaskRuns = [run, ...state.scheduledTaskRuns].slice(0, 100);
  syncScheduledTasks(state);
  return { run, subscription };
}

export function refreshSubscriptionTask(
  state: DemoState,
): { run: ProxySubscriptionRun; task: ScheduledTask } | undefined {
  const enabled = state.proxySubscriptions.filter((row) => row.enabled);
  const now = new Date();
  let discovered = 0;
  enabled.forEach((row) => {
    discovered += row.node_count;
  });
  state.proxySubscriptions = state.proxySubscriptions.map((row) =>
    row.enabled
      ? {
          ...row,
          last_refresh_at: now.toISOString(),
          last_success_at: now.toISOString(),
          last_error: null,
          consecutive_failures: 0,
          updated_at: now.toISOString(),
        }
      : row,
  );
  const run: ProxySubscriptionRun = {
    id: nextFixtureId(state, "run"),
    task_key: "proxy.subscription.refresh",
    trigger: "manual",
    status: "succeeded",
    started_at: now.toISOString(),
    finished_at: new Date(now.getTime() + 1200).toISOString(),
    summary: {
      subscriptions: enabled.length,
      succeeded: enabled.length,
      failed: 0,
      Discovered: discovered,
      Added: 0,
      Updated: 0,
      Missing: 0,
      Rejected: 0,
    },
    error: null,
  };
  state.scheduledTaskRuns = [run, ...state.scheduledTaskRuns].slice(0, 100);
  syncScheduledTasks(state);
  const task = state.scheduledTasks[0];
  return task ? { run, task } : undefined;
}

const demoImportProtocols: Record<string, true> = {
  http: true,
  https: true,
  socks5: true,
  socks5h: true,
  shadowsocks: true,
  ss: true,
  vmess: true,
  vless: true,
  trojan: true,
};

interface DemoImportNode {
  entry: ProxyImportEntry;
  transport: EgressTransportOptions;
  tls: EgressTLSOptions;
  credentials: unknown;
  identity: string;
}

interface DemoImportParse {
  format: string;
  nodes: DemoImportNode[];
  issues: ProxyImportEntry[];
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record)
        .sort()
        .map((key) => [key, canonicalValue(record[key])]),
    );
  }
  return value;
}

/**
 * Demo 身份与真实 `proxyimport.Identity` 同构：协议、小写主机、端口、归一化
 * 传输/TLS 以及规范化凭据。凭据令牌只用于身份比较，从不进入响应。
 */
function demoImportIdentity(
  protocol: string | undefined,
  server: string | undefined,
  port: number | undefined,
  transport: unknown,
  tls: unknown,
  credentials: unknown,
): string {
  const transportValue: Record<string, unknown> =
    transport && typeof transport === "object" && !Array.isArray(transport)
      ? { network: "tcp", ...(transport as Record<string, unknown>) }
      : { network: "tcp" };
  if (transportValue.network === "xhttp" && !transportValue.mode) transportValue.mode = "auto";
  const tlsValue =
    tls && typeof tls === "object" && !Array.isArray(tls)
      ? { mode: protocol === "trojan" ? "tls" : "none", ...(tls as Record<string, unknown>) }
      : { mode: protocol === "trojan" ? "tls" : "none" };
  const credentialValue =
    credentials && typeof credentials === "object" && Object.keys(credentials).length === 0
      ? null
      : credentials;
  return JSON.stringify([
    protocol ?? "",
    (server ?? "").toLowerCase(),
    port ?? 0,
    canonicalValue(transportValue),
    canonicalValue(tlsValue),
    canonicalValue(credentialValue ?? null),
  ]);
}

function demoImportTransport(url: URL): EgressTransportOptions {
  const transport: EgressTransportOptions = {};
  let network = (url.searchParams.get("type") ?? url.searchParams.get("net") ?? "").toLowerCase();
  if (network === "raw") network = "tcp";
  if (network === "http-upgrade") network = "httpupgrade";
  if (network === "splithttp" || network === "split-http") network = "xhttp";
  if (
    network === "tcp" ||
    network === "ws" ||
    network === "grpc" ||
    network === "httpupgrade" ||
    network === "xhttp"
  )
    transport.network = network;
  const path = url.searchParams.get("path");
  if (path) transport.path = path;
  const host = url.searchParams.get("host");
  if (host) transport.host = host;
  const service = url.searchParams.get("serviceName") ?? url.searchParams.get("service_name");
  if (service) transport.service_name = service;
  const mode = url.searchParams.get("mode");
  if (mode === "auto" || mode === "packet-up" || mode === "stream-up" || mode === "stream-one")
    transport.mode = mode;
  if (transport.network === "xhttp") {
    if (!transport.mode) transport.mode = "auto";
    const extra = url.searchParams.get("extra");
    if (extra) {
      try {
        const parsed = JSON.parse(extra) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          transport.extra = parsed as Record<string, unknown>;
        }
      } catch {
        // Malformed extra is rejected by the real parser; leave it absent here.
      }
    }
  }
  return transport;
}

function demoImportTLS(url: URL): EgressTLSOptions {
  const tls: EgressTLSOptions = {};
  const security = (url.searchParams.get("security") ?? "").toLowerCase();
  if (security === "tls" || security === "reality" || security === "none") tls.mode = security;
  const serverName =
    url.searchParams.get("sni") ??
    url.searchParams.get("serverName") ??
    url.searchParams.get("servername");
  if (serverName) tls.server_name = serverName;
  const alpn = url.searchParams.get("alpn");
  if (alpn) tls.alpn = alpn.split(",").filter(Boolean);
  const fingerprint = url.searchParams.get("fp");
  if (fingerprint) tls.fingerprint = fingerprint;
  const publicKey = url.searchParams.get("pbk");
  if (publicKey) tls.public_key = publicKey;
  const shortId = url.searchParams.get("sid");
  if (shortId) tls.short_id = shortId;
  return tls;
}

function demoImportNode(
  line: string,
  index: number,
): { node: DemoImportNode } | { issue: ProxyImportEntry } {
  const trimmed = line.trim();
  try {
    const url = new URL(trimmed);
    const rawProtocol = url.protocol.replace(":", "");
    if ((rawProtocol === "vmess" || rawProtocol === "ss") && !trimmed.includes("@")) {
      throw new Error("base64 share payload is not supported by the demo parser");
    }
    if (!demoImportProtocols[rawProtocol]) throw new Error("unsupported protocol");
    const protocol =
      rawProtocol === "socks5h"
        ? "socks5"
        : rawProtocol === "ss"
          ? "shadowsocks"
          : rawProtocol === "https"
            ? "http"
            : rawProtocol;
    const port = Number(url.port) || (rawProtocol === "http" ? 80 : 443);
    const name = decodeURIComponent(url.hash.replace(/^#/, ""));
    const hasCredentials = Boolean(url.username || url.password);
    const credentials = hasCredentials ? { username: url.username, password: url.password } : null;
    const transport = demoImportTransport(url);
    const tls = demoImportTLS(url);
    if ((rawProtocol === "https" || rawProtocol === "trojan") && tls.mode === undefined)
      tls.mode = "tls";
    return {
      node: {
        entry: {
          line: index + 1,
          name: name || `${protocol}://${url.hostname}`,
          protocol,
          server: url.hostname,
          port,
          transport: demoImportTransportView(transport),
          tls: demoImportTLSView(tls),
          has_credentials: hasCredentials,
          status: "valid",
        },
        transport,
        tls,
        credentials,
        identity: demoImportIdentity(protocol, url.hostname, port, transport, tls, credentials),
      },
    };
  } catch {
    return {
      issue: {
        line: index + 1,
        status: "invalid",
        code: "proxy_import_invalid_node",
        message: "无法识别的代理节点",
      },
    };
  }
}

function demoClashNode(
  fields: Record<string, string>,
  index: number,
): { node: DemoImportNode } | { issue: ProxyImportEntry } {
  const line = Number(fields.__line ?? index + 1);
  const rawProtocol = (fields.type ?? "").toLowerCase();
  const protocol =
    rawProtocol === "ss"
      ? "shadowsocks"
      : rawProtocol === "https"
        ? "http"
        : rawProtocol === "socks5h"
          ? "socks5"
          : rawProtocol;
  const server = (fields.server ?? "").replace(/^["']|["']$/g, "");
  const port = Number(fields.port);
  if (
    !demoImportProtocols[rawProtocol] ||
    !server ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  ) {
    return {
      issue: {
        line,
        status: "invalid",
        code: "proxy_import_invalid_node",
        message: "Clash 节点缺少受支持的 type/server/port",
      },
    };
  }
  const value = (key: string) => (fields[key] ?? "").replace(/^["']|["']$/g, "");
  const network = value("network").toLowerCase();
  const transport: EgressTransportOptions = {};
  if (["tcp", "ws", "grpc", "httpupgrade", "xhttp"].includes(network))
    transport.network = network as EgressTransportOptions["network"];
  if (value("path")) transport.path = value("path");
  if (value("host")) transport.host = value("host");
  const tlsEnabled = value("tls") === "true" || rawProtocol === "https";
  const tls: EgressTLSOptions = tlsEnabled ? { mode: "tls" } : {};
  if (value("servername") || value("sni")) tls.server_name = value("servername") || value("sni");
  const credentials =
    fields.uuid || fields.password || fields.cipher
      ? { uuid: fields.uuid, flow: fields.flow, password: fields.password, cipher: fields.cipher }
      : null;
  const name = (fields.name ?? "").replace(/^["']|["']$/g, "") || `${protocol}://${server}`;
  return {
    node: {
      entry: {
        line,
        name,
        protocol,
        server,
        port,
        transport: demoImportTransportView(transport),
        tls: demoImportTLSView(tls),
        has_credentials: Boolean(credentials),
        status: "valid",
      },
      transport,
      tls,
      credentials,
      identity: demoImportIdentity(protocol, server, port, transport, tls, credentials),
    },
  };
}

function parseDemoClash(content: string): DemoImportParse {
  const fieldsList: Record<string, string>[] = [];
  let current: Record<string, string> | undefined;
  let inProxies = false;
  for (const [lineIndex, line] of content.split(/\r?\n/).entries()) {
    const lineNo = lineIndex + 1;
    if (/^proxies:\s*$/.test(line)) {
      inProxies = true;
      continue;
    }
    if (!inProxies) continue;
    if (/^\S/.test(line)) break;
    const start = /^\s*-\s+(?=[A-Za-z0-9_-]+:|[{])/.exec(line);
    if (start) {
      if (current) fieldsList.push(current);
      current = { __line: String(lineNo) };
      const rest = line.slice(start[0].length);
      const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(rest);
      if (match) current[match[1]] = match[2].trim();
      continue;
    }
    const match = /^\s+([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (match && current) current[match[1]] = match[2].trim();
  }
  if (current) fieldsList.push(current);
  const nodes: DemoImportNode[] = [];
  const issues: ProxyImportEntry[] = [];
  fieldsList.forEach((fields, index) => {
    const parsed = demoClashNode(fields, index);
    if ("node" in parsed) nodes.push(parsed.node);
    else issues.push(parsed.issue);
  });
  return { format: "clash", nodes, issues };
}

function parseDemoImport(content: string): DemoImportParse {
  if (/^proxies:\s*$/m.test(content)) return parseDemoClash(content);
  const raw = content.trim();
  const format = /^proxies:/.test(raw) ? "clash" : raw.includes("://") ? "raw" : "base64";
  if (!raw.includes("://")) {
    const decoded = decodeDemoBase64(raw);
    if (decoded && decoded.trim() !== raw) {
      const parsed = parseDemoImport(decoded);
      return { format: "base64", nodes: parsed.nodes, issues: parsed.issues };
    }
  }
  if (!raw.includes("://")) {
    return {
      format,
      nodes: [],
      issues: [
        {
          line: 1,
          status: "invalid",
          code: "proxy_subscription_parse_failed",
          message: "demo 只模拟 Raw URI 与 Clash 的可见预览",
        },
      ],
    };
  }
  const nodes: DemoImportNode[] = [];
  const issues: ProxyImportEntry[] = [];
  content.split(/\r?\n/).forEach((line, index) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("//")) return;
    const parsed = demoImportNode(trimmed, index);
    if ("node" in parsed) nodes.push(parsed.node);
    else issues.push(parsed.issue);
  });
  return { format, nodes, issues };
}

function demoImportTransportView(transport: { network?: string; mode?: string }): string {
  return JSON.stringify({
    network: transport.network ?? "tcp",
    ...(transport.mode ? { mode: transport.mode } : {}),
  });
}

function demoImportTLSView(tls: { mode?: string }): string {
  return JSON.stringify(tls.mode ? { mode: tls.mode } : {});
}

function decodeDemoBase64(value: string): string | undefined {
  const compact = value.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
  if (!compact || compact.length % 4 === 1) return undefined;
  const padded = compact + "=".repeat((4 - (compact.length % 4)) % 4);
  try {
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  } catch {
    return undefined;
  }
}

export function previewProxyImport(content: string): ProxyImportView {
  const parsed = parseDemoImport(content);
  const seen = new Set<string>();
  const kept: DemoImportNode[] = [];
  const duplicates: ProxyImportEntry[] = [];
  for (const node of parsed.nodes) {
    if (seen.has(node.identity)) {
      duplicates.push({
        ...node.entry,
        status: "duplicate",
        code: "duplicate",
        message: "duplicate node identity",
      });
      continue;
    }
    seen.add(node.identity);
    kept.push(node);
  }
  const nameCounts = new Map<string, number>();
  for (const node of kept) {
    const name = node.entry.name ?? "demo-scene-imported-node";
    nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
  }
  const entries: ProxyImportEntry[] = [];
  for (const node of kept) {
    const name = node.entry.name ?? "demo-scene-imported-node";
    if ((nameCounts.get(name) ?? 0) > 1) {
      entries.push({
        ...node.entry,
        status: "invalid",
        code: "duplicate_name",
        message: "normalized display name is duplicated in this import",
      });
    } else {
      entries.push(node.entry);
    }
  }
  return { format: parsed.format, entries: [...entries, ...duplicates, ...parsed.issues] };
}

export function commitProxyImport(
  state: DemoState,
  content: string,
): ProxyImportView & { parsed: number } {
  const parsed = parseDemoImport(content);
  const seen = new Set(
    state.egressProxies
      .filter((proxy) => proxy.source === "manual")
      .map((proxy) =>
        demoImportIdentity(
          proxy.protocol,
          proxy.server,
          proxy.port,
          proxy.transport,
          proxy.tls,
          Object.hasOwn(state.egressCredentialTokens, proxy.id)
            ? state.egressCredentialTokens[proxy.id]
            : proxy.has_credentials
              ? "present"
              : null,
        ),
      ),
  );
  const importedEntries: ProxyImportEntry[] = [];
  const duplicates: ProxyImportEntry[] = [];
  const kept: DemoImportNode[] = [];
  for (const node of parsed.nodes) {
    if (seen.has(node.identity)) {
      duplicates.push({
        line: node.entry.line,
        name: node.entry.name,
        status: "duplicate",
        code: "duplicate",
        message: "duplicate node identity",
      });
      continue;
    }
    seen.add(node.identity);
    kept.push(node);
  }
  const existingNames = new Set(state.egressProxies.map((proxy) => proxy.name));
  const nameCounts = new Map<string, number>();
  for (const node of kept) {
    const name = node.entry.name ?? "demo-scene-imported-node";
    nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
  }
  let imported = 0;
  let rejected = parsed.issues.length;
  for (const node of kept) {
    const name = node.entry.name ?? "demo-scene-imported-node";
    if ((nameCounts.get(name) ?? 0) > 1) {
      importedEntries.push({
        line: node.entry.line,
        name,
        status: "invalid",
        code: "duplicate_name",
        message: "normalized display name is duplicated in this import",
      });
      rejected += 1;
      continue;
    }
    if (existingNames.has(name)) {
      importedEntries.push({
        line: node.entry.line,
        name,
        status: "invalid",
        code: "conflict",
        message: "name is already used by an existing proxy",
      });
      rejected += 1;
      continue;
    }
    const proxy = egressView(state, nextFixtureId(state, "egress"), {
      name,
      protocol: (node.entry.protocol ?? "socks5") as EgressProxyInput["protocol"],
      server: node.entry.server ?? `imported-${fixturePrefix}.invalid`,
      port: node.entry.port ?? 1080,
      transport: node.transport,
      tls: node.tls,
      credentials: node.entry.has_credentials ? {} : undefined,
      enabled: false,
    });
    state.egressProxies = [...state.egressProxies, proxy];
    state.egressCredentialTokens[proxy.id] = node.credentials;
    importedEntries.push(node.entry);
    imported += 1;
  }
  return {
    format: parsed.format,
    entries: [...importedEntries, ...parsed.issues, ...duplicates],
    imported,
    skipped: duplicates.length,
    rejected,
    parsed: parsed.nodes.length,
  };
}

export function updatePolicy(
  state: DemoState,
  id: string,
  patch: Omit<UpstreamPolicy, "upstream_id" | "updated_at">,
): UpstreamPolicy | undefined {
  const current = state.policies.find((policy) => policy.upstream_id === id);
  if (!current) return undefined;
  const next: UpstreamPolicy = {
    ...current,
    ...patch,
    updated_at: new Date().toISOString(),
  };
  state.policies = state.policies.map((policy) => (policy.upstream_id === id ? next : policy));
  return next;
}

export function createdKey(key: DownstreamKey): CreatedKey {
  return {
    ...key,
    // Generated by the demo, never typed: the plaintext is synthetic.
    plaintext_key: `tne_demo_scene_${secrets()}`,
  };
}

export function createKey(state: DemoState, input: KeyInput): CreatedKey {
  const now = new Date().toISOString();
  const suffix = secrets().slice(0, 8);
  const key: DownstreamKey = {
    ...input,
    id: nextFixtureId(state, "key"),
    key_prefix: `tne_demo_scene_${suffix}`,
    enabled: true,
    created_at: now,
    last_used_at: null,
  };
  state.keys = [...state.keys, key];
  return createdKey(key);
}

export function updateKey(
  state: DemoState,
  id: string,
  patch: Partial<KeyInput & { enabled: boolean }>,
): DownstreamKey | undefined {
  const current = state.keys.find((key) => key.id === id);
  if (!current) return undefined;
  const next: DownstreamKey = { ...current, ...patch };
  state.keys = state.keys.map((key) => (key.id === id ? next : key));
  return next;
}

export function rotateKey(state: DemoState, id: string): CreatedKey | undefined {
  const current = state.keys.find((key) => key.id === id);
  if (!current) return undefined;
  const suffix = secrets().slice(0, 8);
  const rotated: DownstreamKey = { ...current, key_prefix: `tne_demo_scene_${suffix}` };
  state.keys = state.keys.map((key) => (key.id === id ? rotated : key));
  return createdKey(rotated);
}

export function removeKey(state: DemoState, id: string): boolean {
  if (!state.keys.some((key) => key.id === id)) return false;
  state.keys = state.keys.filter((key) => key.id !== id);
  return true;
}

export function registerVersion(state: DemoState, body: VersionInput): Version {
  const version: Version = {
    id: nextFixtureId(state, "version"),
    version: body.version,
    image_ref: `registry.invalid/token-ne/core:${body.version}`,
    image_digest: body.image_digest ?? null,
    protocol_version: body.protocol_version,
    config_schema_min: body.config_schema_min,
    config_schema_max: body.config_schema_max,
    state: "registered",
  };
  state.cores = { ...state.cores, versions: [...state.cores.versions, version] };
  recordMutation(state, "POST", "/api/cores/versions", `登记版本 ${version.version}`);
  return version;
}

export interface VersionInput {
  version: string;
  image_digest?: string | null;
  protocol_version: number;
  config_schema_min: number;
  config_schema_max: number;
}

export interface DeployInput {
  to_version: string;
  replicas: number;
  initial_weight: 0;
  auto_advance: boolean;
}

export function pullVersion(state: DemoState, id: string): Version | undefined {
  const version = state.cores.versions.find((row) => row.id === id);
  if (!version) return undefined;
  const next: Version = { ...version, image_digest: `sha256:${secrets()}${secrets()}` };
  state.cores = {
    ...state.cores,
    versions: state.cores.versions.map((row) => (row.id === id ? next : row)),
  };
  return next;
}

export function deployVersion(state: DemoState, body: DeployInput): Deployment {
  const now = new Date().toISOString();
  const replicas = Math.max(1, Math.min(10, Math.round(body.replicas)));
  const added: Instance[] = Array.from({ length: replicas }, (_, index) => ({
    id: nextFixtureId(state, "core"),
    version: body.to_version,
    container_name: `${fixturePrefix}-core-${body.to_version.replaceAll(".", "-")}-${index + 1}`,
    weight: 0,
    state: "pending",
    inflight: 0,
    config_revision_applied: null,
    config_revision_desired: 43,
    config_source: "control_plane",
    last_heartbeat_at: null,
  }));
  const deployment: Deployment = {
    id: nextFixtureId(state, "deployment"),
    from_version: state.cores.instances[0]?.version ?? null,
    to_version: body.to_version,
    state: "warming",
    target_weights: Object.fromEntries(added.map((instance) => [instance.id, 0])),
    next_weights: Object.fromEntries(added.map((instance) => [instance.id, 100])),
    auto_advance: body.auto_advance,
    updated_at: now,
  };
  const instances = [...state.cores.instances, ...added];
  state.cores = {
    ...state.cores,
    instances,
    deployments: [...state.cores.deployments, deployment],
  };
  state.spool = buildSpool(instances);
  return deployment;
}

export function shiftDeployment(
  state: DemoState,
  id: string,
  weights: Record<string, number>,
): Deployment | undefined {
  const current = state.cores.deployments.find((row) => row.id === id);
  if (!current) return undefined;
  const next: Deployment = {
    ...current,
    state: "shifting",
    target_weights: weights,
    next_weights: null,
    updated_at: new Date().toISOString(),
  };
  state.cores = {
    ...state.cores,
    deployments: state.cores.deployments.map((row) => (row.id === id ? next : row)),
    instances: state.cores.instances.map((instance) =>
      instance.id in weights ? { ...instance, weight: weights[instance.id] } : instance,
    ),
  };
  return next;
}

export function rollbackDeployment(state: DemoState, id: string): Deployment | undefined {
  const current = state.cores.deployments.find((row) => row.id === id);
  if (!current) return undefined;
  const next: Deployment = {
    ...current,
    state: "rolled_back",
    target_weights: {},
    next_weights: null,
    updated_at: new Date().toISOString(),
  };
  state.cores = {
    ...state.cores,
    deployments: state.cores.deployments.map((row) => (row.id === id ? next : row)),
  };
  return next;
}

export function drainInstance(state: DemoState, id: string, force: boolean): Instance | undefined {
  const current = state.cores.instances.find((row) => row.id === id);
  if (!current) return undefined;
  const next: Instance = {
    ...current,
    state: force ? "stopped" : "draining",
    weight: force ? 0 : current.weight,
  };
  const instances = state.cores.instances.map((row) => (row.id === id ? next : row));
  state.cores = { ...state.cores, instances };
  state.spool = buildSpool(instances);
  return next;
}

export function pruneInstances(state: DemoState, ids: string[]): string[] | undefined {
  const targets = ids
    .map((id) => state.cores.instances.find((row) => row.id === id))
    .filter((instance): instance is Instance => instance !== undefined);
  if (targets.length !== ids.length) return undefined;
  if (targets.some((instance) => instance.state !== "stopped" || instance.weight !== 0))
    return undefined;
  const instances = state.cores.instances.map((instance) =>
    ids.includes(instance.id) ? { ...instance, state: "pruned" } : instance,
  );
  state.cores = { ...state.cores, instances };
  state.spool = buildSpool(instances);
  return ids;
}

export function applyAuthSettings(
  state: DemoState,
  input: {
    revision: number;
    oidc_enabled: boolean;
    issuer_url: string | null;
    client_id: string | null;
    client_secret?: string;
    scopes: string[];
    local_login_enabled: boolean;
    session_ttl_hours: number;
  },
): { conflict: boolean; settings: AuthSettings } {
  const current = state.authSettings;
  if (input.revision !== current.revision) return { conflict: true, settings: current };
  const secretConfigured =
    input.client_secret === undefined
      ? current.client_secret_configured
      : input.client_secret !== "";
  const settings: AuthSettings = {
    ...current,
    revision: current.revision + 1,
    oidc_enabled: input.oidc_enabled,
    issuer_url: input.issuer_url,
    client_id: input.client_id,
    client_secret_configured: secretConfigured,
    scopes: input.scopes,
    local_login_enabled: input.local_login_enabled,
    session_ttl_hours: input.session_ttl_hours,
    updated_at: new Date().toISOString(),
    updated_by: state.admin.username,
  };
  state.authSettings = settings;
  return { conflict: false, settings };
}
