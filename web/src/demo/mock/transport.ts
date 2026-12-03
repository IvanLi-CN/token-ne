import type { ProxySubscriptionInput } from "../../features/proxy/api";
import type { EgressProxyInput } from "../../features/upstreams/api";
import type { AdminError, AuthSettingsInput, LoginRequest } from "../../lib/api";
import { presetFor } from "../scenes";
import { config, login, logout, me } from "./auth";
import {
  allScheduledTaskRuns,
  applyAuthSettings,
  commitProxyImport,
  createEgressProxy,
  createKey,
  createModel,
  createProxySubscription,
  createSystemAPIKey,
  createUpstream,
  type DemoState,
  type DeployInput,
  deployVersion,
  drainInstance,
  egressReferences,
  fixtureId,
  fixturePrefix,
  nextFixtureId,
  previewProxyImport,
  proxySubscriptionBound,
  pruneInstances,
  pullVersion,
  recordMutation,
  refreshProxySubscription,
  refreshSubscriptionTask,
  registerVersion,
  removeEgressProxy,
  removeKey,
  removeModel,
  removeProxySubscription,
  removeUpstream,
  revokeSystemAPIKey,
  rollbackDeployment,
  rotateKey,
  setFeature,
  shiftDeployment,
  testEgressProxy,
  updateDemoScheduledTaskSchedule,
  updateEgressProxy,
  updateKey,
  updateModel,
  updatePolicy,
  updateProxySubscription,
  updateUpstream,
  type VersionInput,
} from "./state";
import {
  breakdown,
  type DemoInterval,
  requestDetail,
  sources,
  summarize,
  timeseries,
} from "./usage";

const requestId = "demo-scene-request";

function failure(
  status: number,
  code: string,
  message: string,
  details: AdminError["error"]["details"] = [],
) {
  return Response.json(
    { error: { code, message, request_id: requestId, details } },
    { status, headers: { "Content-Type": "application/json" } },
  );
}

const demoScheduleAliases: Record<string, string> = {
  "@hourly": "0 * * * *",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@weekly": "0 0 * * 0",
  "@monthly": "0 0 1 * *",
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
};

function normalizeDemoCron(value: string): string | undefined {
  const source = demoScheduleAliases[value.trim()] ?? value.trim();
  const fields = source.split(/\s+/);
  if (fields.length !== 5) return undefined;
  const bounds = [
    [0, 59],
    [0, 23],
    [1, 31],
    [1, 12],
    [0, 7],
  ] as const;
  for (const [index, field] of fields.entries()) {
    const [min, max] = bounds[index];
    for (const part of field.split(",")) {
      const trimmed = part.trim();
      if (trimmed === "") return undefined;
      const [base, stepText] = trimmed.split("/");
      const step = stepText === undefined ? 1 : Number(stepText);
      if (!Number.isInteger(step) || step < 1) return undefined;
      if (base === "*") continue;
      const [startText, endText] = base.split("-");
      const start = Number(startText);
      const end = endText === undefined ? start : Number(endText);
      if (
        !Number.isInteger(start) ||
        !Number.isInteger(end) ||
        start < min ||
        end > max ||
        start > end
      )
        return undefined;
    }
  }
  return source;
}

function validateDemoSubscription(
  state: DemoState,
  body: ProxySubscriptionInput,
  create: boolean,
  currentId?: string,
) {
  const name = (body.name ?? "").trim();
  if (!name || name.length > 100) {
    return failure(422, "validation_failed", "订阅名称无效", [
      { path: "name", reason: "must contain 1 to 100 characters" },
    ]);
  }
  if (state.proxySubscriptions.some((row) => row.id !== currentId && row.name === name)) {
    return failure(409, "conflict", "订阅名称已存在", [
      { path: "name", reason: "a proxy subscription with this name already exists" },
    ]);
  }
  const raw = (body.url ?? "").trim();
  if (!raw && create) {
    return failure(422, "proxy_subscription_url_invalid", "订阅 URL 无效", [
      { path: "url", reason: "is required" },
    ]);
  }
  if (!raw) return undefined;
  if (raw.includes("••")) {
    return failure(422, "proxy_subscription_url_invalid", "订阅 URL 无效", [
      { path: "url", reason: "must not contain the masked URL; send an empty string to keep it" },
    ]);
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return failure(422, "proxy_subscription_url_invalid", "订阅 URL 无效", [
      { path: "url", reason: "must be an http(s) URL" },
    ]);
  }
  if (parsed.protocol !== "https:") {
    return failure(422, "proxy_subscription_url_invalid", "订阅 URL 无效", [
      { path: "url", reason: "must use https" },
    ]);
  }
  const duplicate = Object.entries(state.proxySubscriptionURLs).some(
    ([id, value]) => id !== currentId && value === raw,
  );
  if (duplicate) {
    return failure(409, "proxy_subscription_url_exists", "订阅 URL 已存在");
  }
  return undefined;
}

function unmapped(path: string, method: string) {
  return failure(
    404,
    "demo_unmapped_endpoint",
    `demo 未模拟 ${method} /api${path}；该路径不会回落到真实网络。`,
  );
}

function notFound(what: string) {
  return failure(404, "not_found", `${what}不存在。`);
}

interface Invocation {
  method: string;
  path: string;
  url: URL;
  body: unknown;
}

type Handler = (
  state: DemoState,
  call: Invocation,
) => Response | { response: Response; label: string };

interface Route {
  method: string;
  pattern: RegExp;
  handler: Handler;
}

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

function asNumber(value: string | null): number | undefined {
  if (value === null || value === "") return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function rangeParams(url: URL) {
  return {
    from: url.searchParams.get("from") ?? "",
    to: url.searchParams.get("to") ?? "",
  };
}

function timelineForModel(state: DemoState, model: DemoState["models"][number]) {
  const saved = state.timelines[model.model_id];
  if (saved) return saved;
  const current = model.current_price ?? null;
  return {
    id: `${fixturePrefix}-timeline-${model.model_id}`,
    model_id: model.model_id,
    upstream_id: null,
    scope: "global" as const,
    version: model.timeline_version ?? 1,
    pricing_version: model.billing_state?.pricing_version ?? 1,
    segments: current ? [current] : [],
    current,
    next_change: model.next_change ?? null,
    pricing_gap: model.pricing_gap ?? !current,
  };
}

interface DemoAffinityDetail {
  downstream_key_id: string;
  prompt_cache_key_fingerprint: string;
  epoch: number;
  fallback: {
    upstream_id: string;
    upstream_name: string;
    updated_at: string;
  } | null;
  bindings: Array<{
    resolved_model_id: string;
    requested_model: string;
    upstream_id: string;
    upstream_name: string;
    source: "automatic" | "manual_seed";
    generation: number;
    created_at: string;
    updated_at: string;
    last_used_at: string;
  }>;
}

// Manual demo mutations survive drawer reopens but reset whenever fixture data is rebuilt.
const affinityMemory = new WeakMap<
  DemoState,
  { version: number; entries: Map<string, DemoAffinityDetail | null> }
>();

function affinityMemoryFor(state: DemoState): Map<string, DemoAffinityDetail | null> {
  const current = affinityMemory.get(state);
  if (current && current.version === state.dataVersion) return current.entries;
  const entries = new Map<string, DemoAffinityDetail | null>();
  affinityMemory.set(state, { version: state.dataVersion, entries });
  return entries;
}

function affinityPrompt(path: string) {
  return decodeURIComponent(path.split("/").at(-1) ?? "demo-conversation");
}

function affinityMutationPath(path: string) {
  return path.replace(/\/(?:fallback|reset)$/, "");
}

function affinityIdentity(path: string) {
  const downstream = path.split("/")[2] ?? "demo-downstream";
  return {
    downstream_key_id: downstream,
    prompt_cache_key_fingerprint: `fp-${downstream.slice(-4)}-${affinityPrompt(path).slice(-8)}`,
  };
}

function affinityBinding(
  upstream: DemoState["upstreams"][number],
  model: DemoState["models"][number],
  source: "automatic" | "manual_seed",
  generation: number,
  ageMinutes: number,
) {
  return {
    resolved_model_id: model.model_id,
    requested_model: model.model_id,
    upstream_id: upstream.id,
    upstream_name: upstream.name,
    source,
    generation,
    created_at: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(),
    updated_at: new Date(Date.now() - ageMinutes * 60 * 1000).toISOString(),
    last_used_at: new Date(Date.now() - ageMinutes * 60 * 1000).toISOString(),
  };
}

/**
 * Every demo conversation gets a deterministic affinity shape so the drawer
 * exercises manual fallback, automatic exact, multi-model bindings and a fresh
 * conversation without making the list itself noisy.
 */
function defaultAffinityDetail(state: DemoState, path: string): DemoAffinityDetail | null {
  const prompt = affinityPrompt(path);
  const upstreams = state.upstreams.filter((upstream) => upstream.enabled);
  const models = state.models.filter((model) => model.enabled);
  if (upstreams.length === 0 || models.length === 0) return null;
  const suffix = Number(prompt.match(/(\d+)$/)?.[1] ?? prompt.length);
  const variant = ((suffix % 4) + 4) % 4;
  if (variant === 3) return null;
  const target = upstreams[(Math.max(suffix, 1) - 1) % upstreams.length];
  const identity = affinityIdentity(path);
  const epoch = 3 + (suffix % 5);
  if (variant === 0) {
    return {
      ...identity,
      epoch,
      fallback: {
        upstream_id: target.id,
        upstream_name: target.name,
        updated_at: new Date(Date.now() - 7 * 60 * 1000).toISOString(),
      },
      bindings: [affinityBinding(target, models[0], "manual_seed", 2, 1)],
    };
  }
  if (variant === 1) {
    return {
      ...identity,
      epoch,
      fallback: null,
      bindings: [
        affinityBinding(target, models[Math.min(1, models.length - 1)], "automatic", 1, suffix),
      ],
    };
  }
  const bindings = models
    .slice(0, 2)
    .map((model, index) =>
      affinityBinding(target, model, "manual_seed", 2 + index, suffix + index),
    );
  return {
    ...identity,
    epoch,
    fallback: {
      upstream_id: target.id,
      upstream_name: target.name,
      updated_at: new Date(Date.now() - 12 * 60 * 1000).toISOString(),
    },
    bindings,
  };
}

function affinityDetail(state: DemoState, path: string): DemoAffinityDetail | null {
  const memory = affinityMemoryFor(state);
  if (memory.has(path)) return memory.get(path) ?? null;
  return defaultAffinityDetail(state, path);
}

function bindAffinity(state: DemoState, path: string, body: unknown) {
  const input = (body ?? {}) as { upstream_id?: string };
  const upstream = state.upstreams.find(
    (candidate) => candidate.id === input.upstream_id && candidate.enabled,
  );
  if (!upstream) return failure(422, "upstream_unavailable", "目标上游不存在或已禁用。");
  const normalized = affinityMutationPath(path);
  const current = affinityDetail(state, normalized);
  const identity = affinityIdentity(normalized);
  const epoch = (current?.epoch ?? 0) + 1;
  const now = new Date().toISOString();
  const detail: DemoAffinityDetail = {
    ...identity,
    epoch,
    fallback: { upstream_id: upstream.id, upstream_name: upstream.name, updated_at: now },
    // Manual bind only rebinds exact buckets that already exist. A fresh
    // conversation gets a fallback; it does not fabricate model bindings.
    bindings: (current?.bindings ?? []).map((binding) => ({
      ...binding,
      upstream_id: upstream.id,
      upstream_name: upstream.name,
      source: "manual_seed",
      generation: binding.generation + 1,
      updated_at: now,
    })),
  };
  const memory = affinityMemoryFor(state);
  memory.set(normalized, detail);
  return detail;
}

function clearAffinityFallback(state: DemoState, path: string) {
  const normalized = affinityMutationPath(path);
  const current = affinityDetail(state, normalized);
  const detail: DemoAffinityDetail = {
    ...(current ?? { ...affinityIdentity(normalized), epoch: 0, fallback: null, bindings: [] }),
    epoch: (current?.epoch ?? 0) + 1,
    fallback: null,
    bindings: (current?.bindings ?? []).map((binding) => ({
      ...binding,
      source: "automatic",
      updated_at: new Date().toISOString(),
    })),
  };
  const memory = affinityMemoryFor(state);
  memory.set(normalized, detail);
  return detail;
}

function resetAffinity(state: DemoState, path: string) {
  const normalized = affinityMutationPath(path);
  const current = affinityDetail(state, normalized);
  const detail = {
    ...affinityIdentity(normalized),
    epoch: (current?.epoch ?? 0) + 1,
    fallback: null,
    bindings: [],
  } satisfies DemoAffinityDetail;
  const memory = affinityMemoryFor(state);
  memory.set(normalized, detail);
  return detail;
}

const routes: Route[] = [
  {
    method: "GET",
    pattern: /^\/affinity-bindings\/[^/]+\/[^/]+$/,
    handler: (state, call) => {
      const detail = affinityDetail(state, call.path);
      return detail ? json(detail) : notFound("会话亲和");
    },
  },
  {
    method: "PUT",
    pattern: /^\/affinity-bindings\/[^/]+\/[^/]+\/fallback$/,
    handler: (state, call) => {
      const detail = bindAffinity(state, call.path, call.body);
      return "bindings" in detail ? { response: json(detail), label: "绑定会话亲和" } : detail;
    },
  },
  {
    method: "DELETE",
    pattern: /^\/affinity-bindings\/[^/]+\/[^/]+\/fallback$/,
    handler: (state, call) => {
      const detail = clearAffinityFallback(state, call.path);
      return detail
        ? { response: json(detail), label: "清除会话亲和 fallback" }
        : notFound("fallback");
    },
  },
  {
    method: "POST",
    pattern: /^\/affinity-bindings\/[^/]+\/[^/]+\/reset$/,
    handler: (state, call) => ({
      response: json(resetAffinity(state, call.path)),
      label: "重置会话亲和",
    }),
  },
  {
    method: "GET",
    pattern: /^\/version$/,
    handler: (state) => json(state.version),
  },
  {
    method: "GET",
    pattern: /^\/auth\/me$/,
    handler: (state) => {
      const admin = me(state);
      return admin ? json(admin) : failure(401, "unauthenticated", "演示场景要求重新登录。");
    },
  },
  { method: "GET", pattern: /^\/auth\/config$/, handler: () => json(config()) },
  {
    method: "POST",
    pattern: /^\/auth\/login$/,
    handler: (state, call) => {
      const body = (call.body ?? {}) as Partial<LoginRequest>;
      const admin = login(state, {
        username: String(body.username ?? ""),
        password: String(body.password ?? ""),
      });
      if (!admin) return failure(401, "invalid_credentials", "演示登录需要用户名与密码。");
      return { response: json(admin), label: "演示登录" };
    },
  },
  {
    method: "POST",
    pattern: /^\/auth\/logout$/,
    handler: (state) => {
      logout(state);
      return new Response(null, { status: 204 });
    },
  },
  {
    method: "GET",
    pattern: /^\/settings\/auth$/,
    handler: (state) => json(state.authSettings),
  },
  {
    method: "PUT",
    pattern: /^\/settings\/auth$/,
    handler: (state, call) => {
      const input = (call.body ?? {}) as AuthSettingsInput;
      const result = applyAuthSettings(state, {
        revision: Number(input.revision),
        oidc_enabled: Boolean(input.oidc_enabled),
        issuer_url: input.issuer_url ?? null,
        client_id: input.client_id ?? null,
        ...(input.client_secret === undefined ? {} : { client_secret: input.client_secret }),
        scopes: Array.isArray(input.scopes) ? input.scopes : [],
        local_login_enabled: Boolean(input.local_login_enabled),
        session_ttl_hours: Number(input.session_ttl_hours),
      });
      if (result.conflict) return failure(409, "revision_conflict", "设置已被其他管理员修改。");
      return { response: json(result.settings), label: "保存认证设置" };
    },
  },
  {
    method: "GET",
    pattern: /^\/system-api-keys$/,
    handler: (state) => json({ data: state.systemAPIKeys }),
  },
  {
    method: "POST",
    pattern: /^\/system-api-keys$/,
    handler: (state, call) => {
      const body = (call.body ?? {}) as { name?: unknown; scopes?: unknown };
      const name = typeof body.name === "string" ? body.name.trim() : "";
      const scopes = Array.isArray(body.scopes) ? body.scopes : [];
      const valid = new Set(["upstreams:write", "upstreams:read", "models:fetch"]);
      if (!name || scopes.length === 0 || scopes.some((scope) => !valid.has(String(scope)))) {
        return failure(422, "validation_failed", "系统 API Key 参数无效。");
      }
      const created = createSystemAPIKey(state, {
        name,
        scopes: scopes as Array<"upstreams:write" | "upstreams:read" | "models:fetch">,
      });
      return { response: json(created, 201), label: `创建系统 API Key ${name}` };
    },
  },
  {
    method: "DELETE",
    pattern: /^\/system-api-keys\/([^/]+)$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[2]);
      return revokeSystemAPIKey(state, id)
        ? { response: new Response(null, { status: 204 }), label: `撤销系统 API Key ${id}` }
        : notFound("系统 API Key");
    },
  },
  {
    method: "GET",
    pattern: /^\/features$/,
    handler: (state) => json({ data: state.features }),
  },
  {
    method: "PUT",
    pattern: /^\/features\/([^/]+)$/,
    handler: (state, call) => {
      const key = decodeURIComponent(call.path.split("/")[2]);
      const body = (call.body ?? {}) as {
        value?: boolean | string | number;
        enabled?: boolean;
        expected_revision?: number;
      };
      const target = state.features.find((item) => item.key === key);
      if (!target) return failure(404, "feature_unknown", "功能不存在。");
      if (body.enabled !== undefined && body.value !== undefined)
        return failure(422, "validation_failed", "功能请求无效。");
      if (body.enabled !== undefined && target.control.type !== "toggle")
        return failure(422, "validation_failed", "功能请求无效。");
      const value = body.enabled !== undefined ? body.enabled : body.value;
      const options = target.control.options;
      const valid =
        target.control.type === "toggle"
          ? typeof value === "boolean"
          : target.control.type === "number"
            ? typeof value === "number" &&
              Number.isFinite(value) &&
              (target.control.min === undefined || value >= target.control.min) &&
              (target.control.max === undefined || value <= target.control.max)
            : typeof value === "string" && (options === undefined || options.includes(value));
      if (
        !valid ||
        value === undefined ||
        typeof body.expected_revision !== "number" ||
        !Number.isInteger(body.expected_revision) ||
        body.expected_revision < 0
      )
        return failure(422, "validation_failed", "功能请求无效。");
      const result = setFeature(state, key, value, body.expected_revision);
      if (result.conflict || !result.feature)
        return failure(409, "conflict", "功能 revision 已变化，请刷新后重试。");
      return { response: json(result.feature), label: "更新功能" };
    },
  },
  {
    method: "POST",
    pattern: /^\/settings\/auth\/test$/,
    handler: (state) =>
      json({
        ok: true,
        discovery: {
          issuer: state.authSettings.issuer_url ?? `https://${fixtureId("issuer")}.invalid`,
          authorization_endpoint: `https://${fixtureId("issuer")}.invalid/authorize`,
          token_endpoint: `https://${fixtureId("issuer")}.invalid/token`,
          jwks_uri: `https://${fixtureId("issuer")}.invalid/jwks`,
        },
        warnings: ["demo 只验证 discovery 形状，不发起真实请求。"],
      }),
  },
  {
    method: "POST",
    pattern: /^\/auth\/oidc\/bind\/start$/,
    handler: () => failure(422, "oidc_unavailable", "demo 不提供 OIDC 登录或绑定跳转。"),
  },
  {
    // The login page's OIDC link is a document navigation that window.fetch
    // cannot intercept, so the start endpoints stay explicitly unavailable.
    method: "GET",
    pattern: /^\/auth\/oidc\/(start|callback)$/,
    handler: () => failure(422, "oidc_unavailable", "demo 不提供 OIDC 登录或绑定跳转。"),
  },
  {
    method: "GET",
    pattern: /^\/overview$/,
    handler: (state, call) => {
      const { from, to } = rangeParams(call.url);
      return json(summarize(state.requests, from, to, call.url.searchParams.get("source")));
    },
  },
  {
    method: "GET",
    pattern: /^\/usage\/timeseries$/,
    handler: (state, call) => {
      const { from, to } = rangeParams(call.url);
      const interval = (call.url.searchParams.get("interval") ?? "1h") as DemoInterval;
      const source = call.url.searchParams.get("source");
      return json({ data: timeseries(state.requests, from, to, interval, source) });
    },
  },
  {
    method: "GET",
    pattern: /^\/usage\/breakdown$/,
    handler: (state, call) => {
      const { from, to } = rangeParams(call.url);
      const requested = call.url.searchParams.get("group_by");
      const group = requested === "upstream" || requested === "source" ? requested : "model";
      const source = call.url.searchParams.get("source");
      return json({ data: breakdown(state.requests, from, to, group, source) });
    },
  },
  {
    method: "GET",
    pattern: /^\/usage\/sources$/,
    handler: (state) => json({ data: sources(state.requests) }),
  },
  {
    method: "GET",
    pattern: /^\/requests$/,
    handler: (state, call) => {
      const { from, to } = rangeParams(call.url);
      const model = call.url.searchParams.get("model");
      const upstream = call.url.searchParams.get("upstream");
      const status = asNumber(call.url.searchParams.get("status"));
      const limit = asNumber(call.url.searchParams.get("limit")) ?? 50;
      const cursor = call.url.searchParams.get("cursor");
      const offset = asNumber(cursor?.match(/-(\d+)$/)?.[1] ?? null) ?? 0;
      const start = Date.parse(from);
      const end = Date.parse(to);
      const filtered = state.requests.filter((row) => {
        const at = Date.parse(row.occurred_at);
        return (
          (Number.isNaN(start) || at >= start) &&
          (Number.isNaN(end) || at <= end) &&
          (!model || row.requested_model === model) &&
          (!upstream || row.upstream_id === upstream) &&
          (status === undefined || row.http_status === status)
        );
      });
      const page = filtered.slice(offset, offset + limit);
      const next = offset + limit < filtered.length ? fixtureId("cursor", offset + limit) : null;
      return json({ data: page, next_cursor: next });
    },
  },
  {
    method: "GET",
    pattern: /^\/requests\/([^/]+)$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[2]);
      const row = state.requests.find((item) => item.request_id === id);
      return row ? json(requestDetail(row)) : notFound("请求记录");
    },
  },
  {
    method: "GET",
    pattern: /^\/prices$/,
    handler: () => json({ data: [] }),
  },
  {
    method: "GET",
    pattern: /^\/pricing\/timelines$/,
    handler: (state) => json({ data: state.models.map((model) => timelineForModel(state, model)) }),
  },
  {
    method: "GET",
    pattern: /^\/models\/([^/]+)\/price-timeline$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[2]);
      const model = state.models.find((row) => row.model_id === id);
      return model ? json(timelineForModel(state, model)) : notFound("模型");
    },
  },
  {
    method: "PUT",
    pattern: /^\/models\/([^/]+)\/price-timeline$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[2]);
      const model = state.models.find((row) => row.model_id === id);
      if (!model) return notFound("模型");
      const body = call.body as {
        expected_version?: number;
        confirm_locked?: boolean;
        confirm_history?: boolean;
        segments?: Array<
          Record<string, unknown> & {
            valid_from?: string;
            valid_to?: string | null;
            locked?: boolean;
          }
        >;
      };
      const timeline = timelineForModel(state, model);
      if (body.expected_version !== timeline.version) {
        return failure(409, "price_timeline_conflict", "price timeline version is stale", [
          { path: "expected_version", reason: "reload the timeline and retry" },
        ]);
      }
      const at = Date.now();
      const sorted = [...(body.segments ?? [])].sort(
        (a, b) => Date.parse(String(a.valid_from)) - Date.parse(String(b.valid_from)),
      );
      const billingKeys = [
        "input_usd_per_mtok",
        "cached_input_usd_per_mtok",
        "cache_write_usd_per_mtok",
        "audio_input_usd_per_mtok",
        "audio_output_usd_per_mtok",
        "reasoning_usd_per_mtok",
        "output_usd_per_mtok",
        "image_input_usd_per_mtok",
        "cached_image_input_usd_per_mtok",
        "image_output_usd_per_mtok",
      ] as const;
      const effectiveEnd = (
        segment: Record<string, unknown>,
        next: Record<string, unknown> | undefined,
      ) => {
        const explicit = segment.valid_to ? Date.parse(String(segment.valid_to)) : null;
        const nextStart = next ? Date.parse(String(next.valid_from)) : null;
        return explicit !== null && (nextStart === null || explicit < nextStart)
          ? explicit
          : nextStart;
      };
      const sameBilling = (left: Record<string, unknown>, right: Record<string, unknown>) =>
        billingKeys.every((key) => left[key] === right[key]) &&
        JSON.stringify(left.tiers) === JSON.stringify(right.tiers);
      const oldByStart = new Map(
        timeline.segments.map(
          (segment, index) => [segment.valid_from, { segment, index }] as const,
        ),
      );
      const newStarts = new Set(sorted.map((segment) => String(segment.valid_from)));
      const historicalChanged =
        sorted.some((segment, index) => {
          const start = Date.parse(String(segment.valid_from));
          if (!(start < at)) return false;
          const old = oldByStart.get(String(segment.valid_from));
          if (!old) return true;
          return (
            !sameBilling(segment, old.segment as unknown as Record<string, unknown>) ||
            Boolean(segment.locked) !== Boolean(old.segment.locked) ||
            effectiveEnd(segment, sorted[index + 1]) !==
              effectiveEnd(
                old.segment as unknown as Record<string, unknown>,
                timeline.segments[old.index + 1] as unknown as Record<string, unknown>,
              )
          );
        }) ||
        timeline.segments.some(
          (segment) => Date.parse(segment.valid_from) < at && !newStarts.has(segment.valid_from),
        );
      if (historicalChanged && body.confirm_history !== true) {
        return failure(409, "price_history_immutable", "price history is immutable", [
          { path: "confirm_history", reason: "confirm the historical rewrite and retry" },
        ]);
      }
      const samePlan =
        sorted.length === timeline.segments.length &&
        sorted.every((segment, index) => {
          const old = timeline.segments[index] as unknown as Record<string, unknown>;
          const next = segment as unknown as Record<string, unknown>;
          return (
            Date.parse(String(segment.valid_from)) === Date.parse(String(old.valid_from)) &&
            effectiveEnd(next, sorted[index + 1]) ===
              effectiveEnd(
                old,
                timeline.segments[index + 1] as unknown as Record<string, unknown>,
              ) &&
            sameBilling(next, old)
          );
        });
      const lockChanged = sorted.some(
        (segment, index) => Boolean(segment.locked) !== Boolean(timeline.segments[index]?.locked),
      );
      const profileLocked = timeline.segments.some((segment) => segment.locked);
      if ((!samePlan || lockChanged) && profileLocked && body.confirm_locked !== true) {
        return failure(409, "price_profile_locked", "price profile is locked", [
          { path: "confirm_locked", reason: "confirm the locked profile change and retry" },
        ]);
      }
      if (samePlan) {
        const mapped = timeline.segments.map((segment, index) => ({
          ...segment,
          locked: Boolean(sorted[index]?.locked),
        }));
        const currentIndex = timeline.current
          ? mapped.findIndex((segment) => segment.valid_from === timeline.current?.valid_from)
          : -1;
        const current = currentIndex >= 0 ? mapped[currentIndex] : null;
        const nextTimeline = {
          ...timeline,
          segments: mapped,
          current,
        } as typeof timeline;
        state.timelines[id] = nextTimeline;
        model.current_price = current as typeof model.current_price;
        const updatedAt = new Date().toISOString();
        model.updated_at = updatedAt;
        model.billing_state = model.billing_state
          ? {
              ...model.billing_state,
              locked:
                current?.locked ??
                (sorted.length > 0 ? Boolean(sorted[0].locked) : model.billing_state.locked),
              updated_at: updatedAt,
            }
          : model.billing_state;
        return { response: json(nextTimeline), label: `更新时间轴锁定状态 ${id}` };
      }
      const derived = sorted.map((segment, index) => {
        const next = sorted[index + 1];
        const explicit = segment.valid_to ? Date.parse(String(segment.valid_to)) : null;
        const nextStart = next ? Date.parse(String(next.valid_from)) : null;
        return {
          ...segment,
          valid_to:
            explicit !== null && (nextStart === null || explicit < nextStart)
              ? String(segment.valid_to)
              : (next?.valid_from ?? null),
        };
      });
      const merged: Array<Record<string, unknown>> = [];
      for (const segment of derived) {
        const previous = merged[merged.length - 1];
        if (
          previous &&
          previous.valid_to != null &&
          Date.parse(String(previous.valid_to)) === Date.parse(String(segment.valid_from)) &&
          Date.parse(String(segment.valid_from)) > at &&
          sameBilling(previous, segment) &&
          Boolean(previous.locked) === Boolean(segment.locked)
        ) {
          previous.valid_to = segment.valid_to ?? null;
          continue;
        }
        merged.push({ ...segment });
      }
      const segments: Array<Record<string, unknown>> = merged.map((segment) => {
        const old = oldByStart.get(String(segment.valid_from));
        const reuse =
          old &&
          sameBilling(segment, old.segment as unknown as Record<string, unknown>) &&
          Boolean(segment.locked) === Boolean(old.segment.locked);
        return {
          ...segment,
          id: nextFixtureId(state, "segment"),
          price_revision_id:
            reuse && old?.segment.price_revision_id
              ? old.segment?.price_revision_id
              : nextFixtureId(state, "price-revision"),
        };
      });
      const current =
        [...segments]
          .reverse()
          .find(
            (segment) =>
              Date.parse(String(segment.valid_from)) <= at &&
              (segment.valid_to === null || Date.parse(String(segment.valid_to)) > at),
          ) ?? null;
      const nextChange =
        (segments.find((segment) => Date.parse(String(segment.valid_from)) > at)?.valid_from as
          | string
          | undefined) ?? null;
      const nextTimeline = {
        ...timeline,
        version: timeline.version + 1,
        pricing_version: timeline.pricing_version + 1,
        segments,
        current,
        next_change: nextChange ?? null,
        pricing_gap: current === null,
      } as unknown as typeof timeline;
      const updatedAt = new Date().toISOString();
      state.timelines[id] = nextTimeline;
      state.recalcBatches = [
        {
          id: `${fixturePrefix}-recalc-${state.recalcBatches.length + 1}`,
          origin: "auto",
          actor: null,
          requested_models: [id],
          all_models: false,
          from_at: null,
          to_at: null,
          force: false,
          status: "queued",
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          jobs: [],
        } as unknown as (typeof state.recalcBatches)[number],
        ...state.recalcBatches,
      ];
      model.timeline_version = nextTimeline.version;
      model.updated_at = updatedAt;
      model.current_price = current as typeof model.current_price;
      model.pricing_gap = nextTimeline.pricing_gap;
      model.next_change = nextChange ?? null;
      if (current) {
        const currentFields = current as Record<string, unknown>;
        const {
          valid_from: _from,
          valid_to: _to,
          price_revision_id: _revision,
          source,
          source_id,
          locked,
          id: _id,
          ...billing
        } = currentFields;
        model.billing = billing as unknown as typeof model.billing;
        model.billing_state = {
          source: source === "price_source" ? "price_source" : "manual",
          source_id: (source_id as string | null | undefined) ?? null,
          locked: Boolean(locked),
          price_revision_id: String(currentFields.price_revision_id),
          revision_created_at: updatedAt,
          updated_at: updatedAt,
          pricing_version: nextTimeline.pricing_version,
          effective_from: String(currentFields.valid_from),
          next_change_at: nextChange ?? null,
          segment_count: segments.length,
        };
      } else {
        model.billing = {
          input_usd_per_mtok: null,
          cached_input_usd_per_mtok: null,
          output_usd_per_mtok: null,
        };
        model.billing_state = {
          ...(model.billing_state ?? {
            source: "manual",
            source_id: null,
            locked: false,
            price_revision_id: "",
            revision_created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          }),
          pricing_version: nextTimeline.pricing_version,
          updated_at: updatedAt,
          effective_from: null,
          next_change_at: nextChange ?? null,
          segment_count: segments.length,
        };
      }
      return {
        response: json(nextTimeline),
        label: `发布时间轴 ${id}`,
      };
    },
  },
  {
    method: "GET",
    pattern: /^\/pricing\/recalc\/batches$/,
    handler: (state) => {
      const now = Date.now();
      for (const batch of state.recalcBatches) {
        if (batch.status === "queued" && now - Date.parse(batch.updated_at) >= 3000) {
          batch.status = "completed";
          batch.updated_at = new Date(now).toISOString();
        }
      }
      return json({ data: state.recalcBatches });
    },
  },
  {
    method: "POST",
    pattern: /^\/pricing\/recalc$/,
    handler: (state, call) => {
      const body = call.body as {
        models?: string[];
        all_models?: boolean;
        from_at?: string | null;
        to_at?: string | null;
        force?: boolean;
      };
      const now = new Date().toISOString();
      const batch = {
        id: `${fixturePrefix}-recalc-${state.recalcBatches.length + 1}`,
        origin: "manual" as const,
        actor: null,
        requested_models: body.all_models
          ? state.models.map((model) => model.model_id)
          : (body.models ?? []),
        all_models: Boolean(body.all_models),
        from_at: body.from_at ?? null,
        to_at: body.to_at ?? null,
        force: Boolean(body.force),
        status: "queued" as const,
        created_at: now,
        updated_at: now,
        jobs: [],
      };
      state.recalcBatches = [batch, ...state.recalcBatches];
      return { response: json(batch, 202), label: "创建重算批次" };
    },
  },
  {
    method: "POST",
    pattern: /^\/pricing\/recalc\/batches\/([^/]+)\/(cancel|retry)$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[4]);
      const action = call.path.split("/")[5];
      const batch = state.recalcBatches.find((row) => row.id === id);
      if (!batch) return notFound("重算批次");
      batch.status = action === "cancel" ? "cancelled" : "queued";
      batch.updated_at = new Date().toISOString();
      return { response: json(batch), label: `${action === "cancel" ? "取消" : "重试"}重算批次` };
    },
  },
  {
    method: "GET",
    pattern: /^\/price-sources$/,
    handler: () =>
      json({ data: [{ id: "builtin", name: "内置价目表", enabled: true, last_synced_at: null }] }),
  },
  {
    method: "GET",
    pattern: /^\/price-sources\/builtin\/models$/,
    handler: () =>
      json({ source_id: "builtin", fetched_at: new Date().toISOString(), vendors: [], data: [] }),
  },
  {
    method: "GET",
    pattern: /^\/model-routes$/,
    handler: () => json({ data: [] }),
  },
  {
    method: "GET",
    pattern: /^\/models$/,
    handler: (state) => json({ data: state.models }),
  },
  {
    method: "GET",
    pattern: /^\/models\/([^/]+)$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[2]);
      const model = state.models.find((row) => row.model_id === id);
      return model ? json(model) : notFound("模型");
    },
  },
  {
    method: "POST",
    pattern: /^\/models$/,
    handler: (state, call) => {
      const body = call.body as Parameters<typeof createModel>[1];
      if (state.models.some((model) => model.model_id === body.model_id))
        return failure(409, "model_exists", `模型 ${body.model_id} 已存在。`);
      return { response: json(createModel(state, body), 201), label: `创建模型 ${body.model_id}` };
    },
  },
  {
    method: "PUT",
    pattern: /^\/models\/([^/]+)$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[2]);
      const updated = updateModel(state, id, call.body as Parameters<typeof updateModel>[2]);
      return updated ? { response: json(updated), label: `更新模型 ${id}` } : notFound("模型");
    },
  },
  {
    method: "DELETE",
    pattern: /^\/models\/([^/]+)$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[2]);
      return removeModel(state, id)
        ? { response: new Response(null, { status: 204 }), label: `删除模型 ${id}` }
        : notFound("模型");
    },
  },
  {
    method: "GET",
    pattern: /^\/upstreams$/,
    handler: (state) => json({ data: state.upstreams }),
  },
  {
    method: "POST",
    pattern: /^\/upstreams$/,
    handler: (state, call) => {
      const body = call.body as Parameters<typeof createUpstream>[1];
      return {
        response: json(createUpstream(state, body), 201),
        label: `创建上游 ${body.name}`,
      };
    },
  },
  {
    method: "GET",
    pattern: /^\/upstreams\/([^/]+)$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[2]);
      const upstream = state.upstreams.find((row) => row.id === id);
      return upstream ? json(upstream) : notFound("上游");
    },
  },
  {
    method: "PUT",
    pattern: /^\/upstreams\/([^/]+)$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[2]);
      const updated = updateUpstream(state, id, call.body as Parameters<typeof updateUpstream>[2]);
      return updated
        ? { response: json(updated), label: `更新上游 ${updated.name}` }
        : notFound("上游");
    },
  },
  {
    method: "DELETE",
    pattern: /^\/upstreams\/([^/]+)$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[2]);
      return removeUpstream(state, id)
        ? { response: new Response(null, { status: 204 }), label: `删除上游 ${id}` }
        : notFound("上游");
    },
  },
  {
    method: "POST",
    pattern: /^\/upstreams\/([^/]+)\/test$/,
    handler: () => json({ ok: true, status: 200, duration_ms: 42, error: null }),
  },
  {
    method: "POST",
    pattern: /^\/upstreams\/models\/fetch$/,
    // A plain Response skips the Inspector's mutation log: this probe writes nothing.
    handler: (state) => {
      const behavior = presetFor(state.scene, state.preset).modelFetch;
      if (behavior === "error")
        return failure(502, "upstream_unavailable", "could not read the upstream model list", [
          { path: "base_url", reason: "upstream returned HTTP 401 for /v1/models" },
        ]);
      return json({ data: behavior === "empty" ? [] : (behavior ?? []) });
    },
  },
  {
    method: "GET",
    pattern: /^\/egress-proxies$/,
    handler: (state) => json({ data: state.egressProxies }),
  },
  {
    method: "POST",
    pattern: /^\/egress-proxies$/,
    handler: (state, call) => {
      const body = call.body as EgressProxyInput;
      return {
        response: json(createEgressProxy(state, body), 201),
        label: `创建出站代理 ${body.name}`,
      };
    },
  },
  {
    method: "GET",
    pattern: /^\/egress-proxies\/([^/]+)$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[2]);
      const proxy = state.egressProxies.find((row) => row.id === id);
      return proxy ? json(proxy) : notFound("出站代理");
    },
  },
  {
    method: "PUT",
    pattern: /^\/egress-proxies\/([^/]+)$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[2]);
      const body = call.body as EgressProxyInput;
      const current = state.egressProxies.find((proxy) => proxy.id === id);
      if (!current) return notFound("出站代理");
      const serverChanged = body.server !== undefined && body.server.trim() !== current.server;
      if (
        current.source === "subscription" &&
        ((body.protocol !== undefined && body.protocol !== current.protocol) ||
          serverChanged ||
          (body.port !== undefined && body.port !== current.port) ||
          body.transport !== undefined ||
          body.tls !== undefined ||
          body.credentials !== undefined)
      )
        return failure(422, "egress_profile_read_only", "订阅节点的连接字段只读", [
          { path: "protocol", reason: "only name and enabled may change" },
        ]);
      if (current.source_state === "missing" && body.enabled)
        return failure(409, "egress_profile_missing", "缺失的订阅节点不能启用", [
          { path: "enabled", reason: "wait for the node to reappear" },
        ]);
      const updated = updateEgressProxy(state, id, body);
      return updated
        ? { response: json(updated), label: `更新出站代理 ${updated.name}` }
        : notFound("出站代理");
    },
  },
  {
    method: "DELETE",
    pattern: /^\/egress-proxies\/([^/]+)$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[2]);
      const proxy = state.egressProxies.find((row) => row.id === id);
      if (proxy?.source === "subscription" && proxy.source_state !== "missing")
        return failure(409, "egress_profile_managed", "订阅节点不能单独删除");
      // 被上游引用的档案与真实 API 一致：409 + egress_proxy_id 字段路径。
      const bound = egressReferences(state, id);
      if (bound.length > 0)
        return failure(409, "conflict", "出站代理与现有状态冲突", [
          {
            path: "egress_proxy_id",
            reason: `upstream ${bound[0].id} still binds this profile`,
          },
        ]);
      return removeEgressProxy(state, id)
        ? { response: new Response(null, { status: 204 }), label: `删除出站代理 ${id}` }
        : notFound("出站代理");
    },
  },
  {
    method: "POST",
    pattern: /^\/egress-proxies\/([^/]+)\/test$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[2]);
      const result = testEgressProxy(state, id);
      return result
        ? { response: json(result), label: `测试出站代理 ${id}` }
        : notFound("出站代理");
    },
  },
  {
    method: "POST",
    pattern: /^\/proxy-imports\/preview$/,
    handler: (_state, call) => json(previewProxyImport(bodyString(call.body, "content"))),
  },
  {
    method: "POST",
    pattern: /^\/proxy-imports$/,
    handler: (state, call) => {
      const result = commitProxyImport(state, bodyString(call.body, "content"));
      if (result.parsed === 0) {
        return failure(422, "proxy_import_empty", "proxy import contains no valid nodes");
      }
      return { response: json(result), label: `批量导入代理节点（新增 ${result.imported ?? 0}）` };
    },
  },
  {
    method: "GET",
    pattern: /^\/scheduled-task-runs$/,
    handler: (state) => json({ data: allScheduledTaskRuns(state) }),
  },
  {
    method: "PATCH",
    pattern: /^\/scheduled-tasks\/([^/]+)$/,
    handler: (state, call) => {
      const key = decodeURIComponent(call.path.split("/")[2]);
      const cron = normalizeDemoCron(bodyString(call.body, "cron_expression"));
      if (!cron) {
        return failure(422, "validation_failed", "invalid scheduled task", [
          { path: "cron_expression", reason: "must be a valid five-field cron expression" },
        ]);
      }
      const updated = updateDemoScheduledTaskSchedule(state, key, cron);
      return updated
        ? { response: json(updated), label: "更新计划任务频率" }
        : notFound("计划任务");
    },
  },
  {
    method: "GET",
    pattern: /^\/plan-tasks$/,
    handler: () =>
      json({
        items: [
          {
            task_type: "proxy.subscription.refresh",
            label: "订阅更新",
            group_key: "proxy",
            group_label: "代理",
            lane: "scheduled",
            triggerable: true,
            trigger_params: [],
          },
        ],
      }),
  },
  {
    method: "GET",
    pattern: /^\/scheduled-tasks$/,
    handler: (state) => json({ data: state.scheduledTasks }),
  },
  {
    method: "GET",
    pattern: /^\/scheduled-tasks\/([^/]+)\/runs$/,
    handler: (state, call) => {
      const key = decodeURIComponent(call.path.split("/")[2]);
      const task = state.scheduledTasks.find((row) => row.key === key);
      return task
        ? json({ data: allScheduledTaskRuns(state).filter((run) => run.task_key === key) })
        : notFound("计划任务");
    },
  },
  {
    method: "POST",
    pattern: /^\/scheduled-tasks\/([^/]+)\/run$/,
    handler: (state, call) => {
      const key = decodeURIComponent(call.path.split("/")[2]);
      const task = state.scheduledTasks.find((row) => row.key === key);
      if (!task) return notFound("计划任务");
      const result = refreshSubscriptionTask(state);
      return result ? { response: json(result), label: "运行计划任务" } : notFound("计划任务");
    },
  },
  {
    method: "GET",
    pattern: /^\/proxy-subscriptions$/,
    handler: (state) => json({ data: state.proxySubscriptions }),
  },
  {
    method: "POST",
    pattern: /^\/proxy-subscriptions\/validate$/,
    handler: (_state, call) => {
      const url = bodyString(call.body, "url").trim();
      if (!url)
        return failure(422, "proxy_subscription_url_invalid", "subscription URL is invalid");
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        return failure(422, "proxy_subscription_url_invalid", "subscription URL is invalid");
      }
      if (parsed.protocol !== "https:")
        return failure(422, "proxy_subscription_url_invalid", "subscription URL must use https");
      if (!parsed.hostname.endsWith(".invalid") && parsed.hostname !== "xp.example.test")
        return failure(502, "proxy_subscription_fetch_failed", "subscription URL is unreachable");
      return json(
        previewProxyImport(
          `vless://demo-scene@validated-${fixtureId("node")}.invalid:443#demo-scene-validated`,
        ),
      );
    },
  },
  {
    method: "POST",
    pattern: /^\/proxy-subscriptions$/,
    handler: (state, call) => {
      const body = call.body as ProxySubscriptionInput;
      const invalid = validateDemoSubscription(state, body, true);
      if (invalid) return invalid;
      return {
        response: json(createProxySubscription(state, body), 201),
        label: `创建代理订阅 ${body.name}`,
      };
    },
  },
  {
    method: "GET",
    pattern: /^\/proxy-subscriptions\/([^/]+)\/url$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[2]);
      if (!state.proxySubscriptions.some((row) => row.id === id)) return notFound("代理订阅");
      const url = state.proxySubscriptionURLs[id];
      return url ? json({ url }) : notFound("代理订阅 URL");
    },
  },
  {
    method: "POST",
    pattern: /^\/proxy-subscriptions\/([^/]+)\/refresh$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[2]);
      const result = refreshProxySubscription(state, id);
      return result
        ? { response: json(result), label: `刷新代理订阅 ${result.subscription.name}` }
        : notFound("代理订阅");
    },
  },
  {
    method: "GET",
    pattern: /^\/proxy-subscriptions\/([^/]+)$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[2]);
      const subscription = state.proxySubscriptions.find((row) => row.id === id);
      return subscription ? json(subscription) : notFound("代理订阅");
    },
  },
  {
    method: "PUT",
    pattern: /^\/proxy-subscriptions\/([^/]+)$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[2]);
      const body = call.body as ProxySubscriptionInput;
      const invalid = validateDemoSubscription(state, body, false, id);
      if (invalid) return invalid;
      const updated = updateProxySubscription(state, id, body);
      return updated
        ? { response: json(updated), label: `更新代理订阅 ${updated.name}` }
        : notFound("代理订阅");
    },
  },
  {
    method: "DELETE",
    pattern: /^\/proxy-subscriptions\/([^/]+)$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[2]);
      if (proxySubscriptionBound(state, id))
        return failure(409, "proxy_subscription_bound", "订阅仍有节点被上游绑定", [
          { path: "subscription_id", reason: "an imported profile is still bound by an upstream" },
        ]);
      return removeProxySubscription(state, id)
        ? { response: new Response(null, { status: 204 }), label: `删除代理订阅 ${id}` }
        : notFound("代理订阅");
    },
  },
  {
    method: "GET",
    pattern: /^\/upstreams\/([^/]+)\/model-policy$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[2]);
      const policy = state.policies.find((row) => row.upstream_id === id);
      return policy ? json(policy) : notFound("上游策略");
    },
  },
  {
    method: "PUT",
    pattern: /^\/upstreams\/([^/]+)\/model-policy$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[2]);
      const body = call.body as {
        default_action: "allow" | "deny";
        allow_patterns: string[];
        deny_patterns: string[];
      };
      const updated = updatePolicy(state, id, body);
      return updated
        ? { response: json(updated), label: "更新上游承接策略" }
        : notFound("上游策略");
    },
  },
  {
    method: "GET",
    pattern: /^\/downstream-keys$/,
    handler: (state) => json({ data: state.keys }),
  },
  {
    method: "POST",
    pattern: /^\/downstream-keys$/,
    handler: (state, call) => {
      const body = call.body as Parameters<typeof createKey>[1];
      return {
        response: json(createKey(state, body), 201),
        label: `创建 Key ${body.name}`,
      };
    },
  },
  {
    method: "PUT",
    pattern: /^\/downstream-keys\/([^/]+)$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[2]);
      const updated = updateKey(state, id, call.body as Parameters<typeof updateKey>[2]);
      return updated
        ? { response: json(updated), label: `更新 Key ${updated.name}` }
        : notFound("Key");
    },
  },
  {
    method: "POST",
    pattern: /^\/downstream-keys\/([^/]+)\/rotate$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[2]);
      const rotated = rotateKey(state, id);
      return rotated
        ? { response: json(rotated), label: `轮换 Key ${rotated.name}` }
        : notFound("Key");
    },
  },
  {
    method: "DELETE",
    pattern: /^\/downstream-keys\/([^/]+)$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[2]);
      return removeKey(state, id)
        ? { response: new Response(null, { status: 204 }), label: `删除 Key ${id}` }
        : notFound("Key");
    },
  },
  {
    method: "GET",
    pattern: /^\/cores$/,
    handler: (state) => json(state.cores),
  },
  {
    method: "GET",
    pattern: /^\/cores\/spool$/,
    handler: (state) => json({ data: state.spool }),
  },
  {
    method: "GET",
    pattern: /^\/data-plane-settings$/,
    handler: (state) => json(state.dataPlane),
  },
  {
    method: "PUT",
    pattern: /^\/data-plane-settings$/,
    handler: (state, call) => {
      const body = call.body as Partial<DemoState["dataPlane"]>;
      const before = state.dataPlane;
      state.dataPlane = {
        stream_usage_injection: Boolean(body.stream_usage_injection),
        default_request_compression_algorithm:
          body.default_request_compression_algorithm ??
          before.default_request_compression_algorithm,
        default_request_compression_level:
          body.default_request_compression_level ?? before.default_request_compression_level,
      };
      const compressionChanged =
        state.dataPlane.default_request_compression_algorithm !==
          before.default_request_compression_algorithm ||
        state.dataPlane.default_request_compression_level !==
          before.default_request_compression_level;
      return {
        response: json(state.dataPlane),
        label: compressionChanged
          ? `请求压缩默认值 ${state.dataPlane.default_request_compression_algorithm} + ${state.dataPlane.default_request_compression_level}`
          : `流式 usage 注入 ${state.dataPlane.stream_usage_injection ? "开启" : "关闭"}`,
      };
    },
  },
  {
    method: "POST",
    pattern: /^\/cores\/versions$/,
    handler: (state, call) => {
      const version = registerVersion(state, call.body as VersionInput);
      return { response: json(version, 201), label: `登记版本 ${version.version}` };
    },
  },
  {
    method: "POST",
    pattern: /^\/cores\/versions\/([^/]+)\/pull$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[3]);
      const version = pullVersion(state, id);
      return version
        ? { response: json(version), label: `拉取镜像 ${version.version}` }
        : notFound("核心版本");
    },
  },
  {
    method: "POST",
    pattern: /^\/cores\/deploy$/,
    handler: (state, call) => {
      const deployment = deployVersion(state, call.body as DeployInput);
      return { response: json(deployment, 201), label: `部署 ${deployment.to_version}` };
    },
  },
  {
    method: "POST",
    pattern: /^\/cores\/deployments\/([^/]+)\/(shift|rollback)$/,
    handler: (state, call) => {
      const [, id, action] =
        call.path.match(/^\/cores\/deployments\/([^/]+)\/(shift|rollback)$/) ?? [];
      const target = decodeURIComponent(id ?? "");
      if (action === "rollback") {
        const deployment = rollbackDeployment(state, target);
        return deployment
          ? { response: json(deployment), label: "回滚部署" }
          : notFound("部署记录");
      }
      const body = call.body as { weights: Record<string, number> };
      const deployment = shiftDeployment(state, target, body.weights ?? {});
      return deployment
        ? { response: json(deployment), label: "切换部署权重" }
        : notFound("部署记录");
    },
  },
  {
    method: "POST",
    pattern: /^\/cores\/instances\/([^/]+)\/drain$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[3]);
      const body = call.body as { force?: boolean };
      const instance = drainInstance(state, id, Boolean(body.force));
      return instance
        ? { response: json(instance), label: `排水实例 ${instance.container_name}` }
        : notFound("核心实例");
    },
  },
  {
    method: "POST",
    pattern: /^\/cores\/prune$/,
    handler: (state, call) => {
      const body = call.body as { instance_ids: string[] };
      const pruned = pruneInstances(state, body.instance_ids ?? []);
      return pruned
        ? { response: json({ pruned }), label: `清理实例 ${pruned.join("、")}` }
        : failure(409, "instance_not_prunable", "仅可清理已停止且权重为 0 的实例。");
    },
  },
];

function parseBody(init: RequestInit | undefined): unknown {
  if (typeof init?.body !== "string") return undefined;
  try {
    return JSON.parse(init.body);
  } catch {
    return undefined;
  }
}

/** Bodies are parsed JSON, not typed input; read one string without trusting a shape. */
function bodyString(body: unknown, key: string): string {
  if (!body || typeof body !== "object") return "";
  const value = Reflect.get(body, key);
  return typeof value === "string" ? value : "";
}

/**
 * Install the mock transport. Must run before `createRoot().render()` so the
 * production `sessionLoader` already sees the demo identity (REQ-DEMO-002).
 * `/api/*` never falls through: an unmodelled call fails loudly.
 */
export function installMockTransport(state: DemoState, onMutation?: () => void): () => void {
  const original = window.fetch;
  const mock = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const raw = input instanceof Request ? input.url : String(input);
    const url = new URL(raw, window.location.origin);
    if (!url.pathname.startsWith("/api/")) return original(input, init);
    const method = (
      init?.method ?? (input instanceof Request ? input.method : "GET")
    ).toUpperCase();
    const path = url.pathname.slice("/api".length);
    // The `slow` network toggle only delays the mock; nothing leaves the page.
    if (state.share.network === "slow") await new Promise((resolve) => setTimeout(resolve, 400));
    const route = routes.find((entry) => entry.method === method && entry.pattern.test(path));
    if (!route) return unmapped(path, method);
    const result = route.handler(state, { method, path, url, body: parseBody(init) });
    if (result instanceof Response) return result;
    if (method !== "GET") {
      recordMutation(state, method, `/api${path}`, result.label);
      // Let the Inspector re-render and refresh the production queries.
      onMutation?.();
    }
    return result.response;
  };
  window.fetch = mock as typeof window.fetch;
  return () => {
    if (window.fetch === (mock as typeof window.fetch)) window.fetch = original;
  };
}
