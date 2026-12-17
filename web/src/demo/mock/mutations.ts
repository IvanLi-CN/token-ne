import type { Deployment, Instance, Version } from "../../features/cores/api";
import type { CreatedKey, DownstreamKey, KeyInput } from "../../features/keys/api";
import type { Model, ModelInput, ModelUpdateInput } from "../../features/models/api";
import type {
  ProxySubscription,
  ProxySubscriptionInput,
  ProxySubscriptionRun,
} from "../../features/proxy/api";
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
  Upstream,
  UpstreamInput,
  UpstreamTrash,
  UpstreamUpdate,
} from "../../features/upstreams/api";
import type { AuthSettings, Billing, Feature, UpstreamPolicy } from "../../lib/api";
import { fixturePrefix, nextFixtureId } from "./fixture-kit";
import { buildScheduledTasks, buildSpool, globalCron, nextDemoCronAt } from "./fixtures";
import { demoUpstreamEgressConflict } from "./mutations-egress";
import type { DemoState } from "./state-types";

function syncScheduledTasks(state: DemoState, cron: string = globalCron(state)): void {
  const retention = state.scheduledTasks.find((task) => task.kind === "retention.prune");
  state.scheduledTasks = buildScheduledTasks(state.proxySubscriptions, cron).map((task) =>
    task.kind === "retention.prune" && retention ? retention : task,
  );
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
  const now = new Date().toISOString();
  const validFrom = now;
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
        return { ...segment, locked: false, valid_to: end > cutoff ? validFrom : segment.valid_to };
      });
    const timeline = {
      ...retained,
      version: retained.version + 1,
      pricing_version: 2,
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
    egress_proxy_ids: fields.egress_proxy_ids ?? [],
    egress_selection: fields.egress_selection ?? "sticky",
    id: nextFixtureId(state, "upstream"),
    // The typed secret is never stored or echoed; only a synthetic hint remains.
    api_key_hint: api_key ? `sk-demo-scene-…${secrets().slice(0, 4)}` : null,
    capabilities_revision: 1,
    created_at: now,
    updated_at: now,
  };
  state.upstreams = [...state.upstreams, upstream];
  for (const id of upstream.egress_proxy_ids) ensureEgressInboundPort(state, id);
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
  for (const member of next.egress_proxy_ids) ensureEgressInboundPort(state, member);
  return next;
}

// Archive keeps the row and its policy, moves it out of live reads, and records
// the same fields the production trash projection returns. Repeating it is
// idempotent.
export function archiveUpstream(state: DemoState, id: string, reason?: string | null): boolean {
  const current = state.upstreams.find((upstream) => upstream.id === id);
  if (!current) return state.archivedUpstreams.some((upstream) => upstream.id === id);
  const now = new Date().toISOString();
  // 名称按成员 id 稳定排序，与服务端的 array_agg(... order by b.proxy_id) 一致。
  const egressNames = [...current.egress_proxy_ids]
    .sort()
    .flatMap((memberId) =>
      state.egressProxies.filter((proxy) => proxy.id === memberId).map((proxy) => proxy.name),
    );

  const archived: UpstreamTrash = {
    ...current,
    archived_at: now,
    archived_by: "演示管理员",
    archive_reason: reason ?? null,
    binding_count: current.models.length,
    route_count: 0,
    price_override_count: 0,
    egress_proxy_names: egressNames,
    external_reference_count: 0,
  };
  state.upstreams = state.upstreams.filter((upstream) => upstream.id !== id);
  state.archivedUpstreams = [
    archived,
    ...state.archivedUpstreams.filter((upstream) => upstream.id !== id),
  ];
  return true;
}

function liveUpstream(archived: UpstreamTrash): Upstream {
  return {
    id: archived.id,
    name: archived.name,
    kind: archived.kind,
    base_url: archived.base_url,
    auth_style: archived.auth_style,
    enabled: archived.enabled,
    egress_proxy_ids: archived.egress_proxy_ids,
    egress_selection: archived.egress_selection,
    request_compression_algorithm: archived.request_compression_algorithm,
    connect_timeout_ms: archived.connect_timeout_ms,
    first_byte_timeout_ms: archived.first_byte_timeout_ms,
    idle_timeout_ms: archived.idle_timeout_ms,
    models: archived.models,
    wire_protocol: archived.wire_protocol,
    source: archived.source,
    api_key_hint: archived.api_key_hint,
    capabilities_revision: archived.capabilities_revision,
    created_at: archived.created_at,
    updated_at: archived.updated_at,
  };
}

export function restoreUpstream(
  state: DemoState,
  id: string,
): { restored: boolean; conflict?: string; name?: string } {
  const archived = state.archivedUpstreams.find((upstream) => upstream.id === id);
  if (!archived) return { restored: false };
  const conflict = demoUpstreamEgressConflict(state, archived.base_url);
  if (conflict) return { restored: false, conflict, name: archived.name };
  state.archivedUpstreams = state.archivedUpstreams.filter((upstream) => upstream.id !== id);
  state.upstreams = [...state.upstreams, liveUpstream(archived)];
  return { restored: true };
}

export function purgeUpstream(state: DemoState, id: string): boolean {
  if (!state.archivedUpstreams.some((upstream) => upstream.id === id)) return false;
  state.archivedUpstreams = state.archivedUpstreams.filter((upstream) => upstream.id !== id);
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

export function egressView(state: DemoState, id: string, input: EgressProxyInput): EgressProxy {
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
  return [...state.upstreams, ...state.archivedUpstreams].filter((upstream) =>
    upstream.egress_proxy_ids.includes(id),
  );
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
  if (task.kind === "retention.prune") {
    state.scheduledTasks = state.scheduledTasks.map((row) =>
      row.key === key
        ? {
            ...row,
            interval_seconds: interval,
            cron_expression: cron,
            next_run_at: row.enabled ? nextAt : null,
            updated_at: new Date().toISOString(),
          }
        : row,
    );
    return state.scheduledTasks.find((row) => row.key === key);
  }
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

export function refreshRetentionTask(
  state: DemoState,
): { run: ProxySubscriptionRun; task: ScheduledTask } | undefined {
  const task = state.scheduledTasks.find((row) => row.kind === "retention.prune");
  if (!task) return undefined;
  const now = new Date();
  const finished = new Date(now.getTime() + 500).toISOString();
  const run: ProxySubscriptionRun = {
    id: nextFixtureId(state, "run"),
    task_key: "retention.prune",
    trigger: "manual",
    status: "succeeded",
    started_at: now.toISOString(),
    finished_at: finished,
    summary: { usage_events: 0, audit_events: 0, batches: 1 },
    error: null,
  };
  const updated: ScheduledTask = {
    ...task,
    last_started_at: run.started_at,
    last_finished_at: finished,
    last_status: "succeeded",
    last_error: null,
    consecutive_failures: 0,
    updated_at: finished,
  };
  state.scheduledTaskRuns = [run, ...state.scheduledTaskRuns].slice(0, 100);
  state.scheduledTasks = state.scheduledTasks.map((row) => (row.key === task.key ? updated : row));
  return { run, task: updated };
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

/**
 * The demo save mirrors the API contract: a trimmed IANA region name, and a
 * stored value always reports `database` as its source.
 */
export function applyGeneralSettings(
  state: DemoState,
  raw: unknown,
): { reason?: "required" | "invalid" } {
  // The API treats a missing field as required and a blank string as UTC.
  if (typeof raw !== "string") return { reason: "required" };
  const name = raw.trim() === "" ? "UTC" : raw.trim();
  // Intl also accepts numeric offsets such as `+05:30`; the API only takes IANA
  // region names, so reject those here instead of answering 200.
  if (/^[+-]/.test(name)) return { reason: "invalid" };
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: name });
  } catch {
    return { reason: "invalid" };
  }
  state.generalSettings = { timezone: name, effective_source: { timezone: "database" } };
  return {};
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
