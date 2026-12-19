import { matchPath } from "react-router";
import type { Capability, UpstreamDraft } from "../../features/upstreams/api";
import { demoRoutePath } from "../base-path";

/**
 * Scene registry. A scene is a final sub-page the production router can locate;
 * everything that only changes data or mock behavior inside that page is a
 * preset (see `presets`), not another scene.
 */
export const sceneIds = [
  "overview",
  "live",
  "records",
  "analytics",
  "operations",
  "live-conversation",
  "live-upstream",
  "requests",
  "models",
  "models-edit",
  "upstreams",
  "upstreams-model",
  "upstreams-new",
  "upstreams-edit",
  "keys",
  "access-keys",
  "cores",
  "core-deployments",
  "system-api-keys",
  "proxy",
  "proxy-new",
  "proxy-edit",
  "proxy-egress-new",
  "proxy-egress-edit",
  "proxy-import",
  "tasks",
  "features",
  "prices",
  "settings",
  "session-expired",
] as const;

export type SceneId = (typeof sceneIds)[number];

export const defaultScene: SceneId = "overview";

export function isSceneId(value: string | null | undefined): value is SceneId {
  return sceneIds.some((id) => id === value);
}

export interface SceneDefinition {
  label: string;
  /** Concrete production route used when the Inspector enters this scene. */
  path: string;
  /** Route family (with parameters) that also belongs to this scene. */
  match?: string;
  summary: string;
}

/** Matches `fixtureId("upstream", 0)`; the settings scene needs a concrete URL. */
export const demoUpstreamId = "demo-scene-upstream-1";
/**
 * Upstream the demo's 5-minute affinity buckets actually target, so the detail
 * scene has conversations and models to show.
 */
export const demoDetailUpstreamId = "demo-scene-upstream-3";
export const demoSubscriptionId = "demo-scene-subscription-1";
export const demoEgressId = "demo-scene-egress-1";

export const scenes: Record<SceneId, SceneDefinition> = {
  overview: { label: "总览", path: "/", summary: "用量、趋势与最近请求" },
  live: { label: "会话", path: "/live/sessions", summary: "实时会话、在途请求与运行态" },
  records: { label: "记录", path: "/live/records", summary: "实时在途与终态记录" },
  analytics: { label: "分析", path: "/live/analytics", summary: "实时模型性能、错误与热图" },
  operations: { label: "运行态", path: "/live/operations", summary: "新鲜度、路由、代理与核心" },
  "live-conversation": {
    label: "会话详情",
    path: "/live/conversations/demo-scene-key-1/demo-scene-cache-2",
    match: "/live/conversations/:downstream_key_id/:prompt_cache_key",
    summary: "深链会话：亲和、作用域调用记录与实时尾部",
  },
  "live-upstream": {
    label: "上游详情",
    path: `/upstreams/${demoDetailUpstreamId}/conversations`,
    match: "/upstreams/:upstream_id/:tab",
    summary: "上游详情：对话、模型、记录、路由与设置五个 URL 分区",
  },
  requests: {
    label: "记录历史",
    path: "/live/records?mode=history",
    summary: "含失败样本的请求历史",
  },
  models: { label: "模型", path: "/system/models", summary: "系统模型清单与启停" },
  "models-edit": {
    label: "编辑模型",
    path: "/system/models/demo-scene-atlas/edit",
    match: "/system/models/:model_id/edit",
    summary: "模型元数据与全局价格时间轴",
  },
  upstreams: {
    label: "上游",
    path: "/upstreams?presentation=list",
    summary: "上游列表与连通性测试",
  },
  "upstreams-model": {
    label: "上游档位看板",
    path: "/upstreams?presentation=model",
    summary: "系统模型 × 档位看板；拖动芯片改绑定档位",
  },
  "upstreams-new": { label: "创建上游", path: "/upstreams/new", summary: "创建上游页面" },
  "upstreams-edit": {
    label: "上游设置",
    path: `/upstreams/${demoUpstreamId}/settings`,
    match: "/upstreams/:upstream_id/settings",
    summary: "上游详情的设置分区；默认打开演示上游 Atlas",
  },
  keys: {
    label: "下游密钥",
    path: "/system/access-keys#downstream-keys",
    summary: "访问密钥页内的下游访问凭据",
  },
  "access-keys": {
    label: "访问密钥",
    path: "/system/access-keys",
    summary: "系统 API Key 与下游密钥两个区块",
  },
  cores: {
    label: "Cores",
    path: "/system/cores",
    summary: "部署摘要、核心实例与版本、数据面设置",
  },
  "core-deployments": {
    label: "部署记录",
    path: "/system/cores/deployments",
    summary: "完整部署记录、阶段权重与回滚",
  },
  "system-api-keys": {
    label: "系统 API Key",
    path: "/system/access-keys#system-api-keys",
    summary: "访问密钥页内的管理面 Bearer 凭据与 scopes",
  },
  proxy: {
    label: "代理",
    path: "/system/proxy",
    summary: "订阅、添加的代理、全部代理与筛选",
  },
  "proxy-new": {
    label: "新增代理订阅",
    path: "/system/proxy/subscriptions/new",
    summary: "独立编辑页：创建订阅并验证节点",
  },
  "proxy-edit": {
    label: "编辑代理订阅",
    path: `/system/proxy/subscriptions/${demoSubscriptionId}/edit`,
    match: "/system/proxy/subscriptions/:subscription_id/edit",
    summary: "独立编辑页：上方编辑，下方预览订阅节点",
  },
  "proxy-egress-new": {
    label: "创建出站代理",
    path: "/system/proxy/egress/new",
    summary: "独立编辑页：连接、传输、TLS 与凭据",
  },
  "proxy-egress-edit": {
    label: "编辑出站代理",
    path: `/system/proxy/egress/${demoEgressId}/edit`,
    match: "/system/proxy/egress/:proxy_id/edit",
    summary: "独立编辑页：编辑连接并在下方查看运行与绑定",
  },
  "proxy-import": {
    label: "粘贴导入节点",
    path: "/system/proxy/import",
    summary: "粘贴 Raw URI、Base64 或 Clash YAML，预览后导入",
  },
  tasks: {
    label: "计划任务",
    path: "/system/tasks",
    summary: "任务列表、cron 频率与执行记录",
  },
  features: { label: "功能", path: "/system/features", summary: "产品功能开关" },
  prices: { label: "价格", path: "/system/models#prices", summary: "价格档案与价格同步" },
  settings: { label: "设置", path: "/system/settings", summary: "认证、OIDC 与常规设置" },
  "session-expired": {
    label: "会话过期",
    path: "/",
    summary: "登录跳转演练：先 401，登录后进入管理面",
  },
};

/**
 * A preset belongs to one scene: it changes default values or mock hijacks
 * without moving the route. The first preset is the scene's default.
 */
export interface PresetDefinition {
  id: string;
  label: string;
  summary: string;
  /** Proxy inventory shape; other scenes ignore it. */
  proxyData?: ProxyPresetData;
  /** Seed for the create-upstream form. */
  upstreamDraft?: UpstreamDraft;
  /** How the mock `/v1/models` probe answers on this scene + preset. */
  modelFetch?: readonly string[] | "empty" | "error";
  /** Initial fetch display; a later click still calls the mock above. */
  fetchPreview?: "models" | "empty" | "error" | "idle";
  /** Explicit seeded list, used when a preview must omit an existing binding. */
  fetchPreviewModels?: readonly string[];
  /** Seed local bindings for the create page so missing-upstream is visible. */
  upstreamModels?: readonly Capability[];
}

export type ProxyPresetData =
  | "full"
  | "empty"
  | "subscriptions-only"
  | "failures"
  | "manual-only"
  | "all-disabled";

/** Names the model-fetch presets serve from their mock `/v1/models`. */
export const demoFetchedModelIds = [
  "atlas-1",
  "atlas-mini-1",
  "atlas-embed-3",
  "atlas-vision-2",
  "demo-scene-atlas",
] as const;

const draft: UpstreamDraft = {
  name: "模型拉取演示",
  base_url: "https://fetch-demo-scene.invalid",
  api_key: "sk-demo-scene-fetch",
};

const modelFetch: PresetDefinition = {
  id: "model-fetch",
  label: "获取模型列表",
  summary: "初始展示 5 个模型；点击重新获取仍返回 5 个",
  upstreamDraft: draft,
  modelFetch: demoFetchedModelIds,
  fetchPreview: "models",
};

const fetchEmpty: PresetDefinition = {
  id: "fetch-empty",
  label: "获取模型空结果",
  summary: "mock /v1/models 返回空数组（获取结果为空）",
  upstreamDraft: draft,
  modelFetch: "empty",
  fetchPreview: "empty",
};

const fetchError: PresetDefinition = {
  id: "fetch-error",
  label: "获取模型失败",
  summary: "mock /v1/models 返回 502",
  upstreamDraft: draft,
  modelFetch: "error",
  fetchPreview: "error",
};

const missingUpstreamModels = ["atlas-mini-1", "atlas-embed-3"] as const;

const missingUpstream: PresetDefinition = {
  id: "missing-upstream",
  label: "上游缺少已绑定模型",
  summary: "本地仍绑定 atlas-1，但本次 /v1/models 不再返回它",
  upstreamDraft: draft,
  upstreamModels: [
    { upstream_model_id: "atlas-1", model_id: "demo-scene-atlas", tier: "standard" },
  ],
  modelFetch: missingUpstreamModels,
  fetchPreview: "models",
  fetchPreviewModels: missingUpstreamModels,
};

const bindingConflict: PresetDefinition = {
  id: "binding-conflict",
  label: "绑定冲突",
  summary: "两行复用同一个系统模型；保存前即被阻止",
  upstreamDraft: draft,
  upstreamModels: [
    { upstream_model_id: "demo-scene-atlas", model_id: "demo-scene-atlas", tier: "standard" },
    { upstream_model_id: "demo-scene-atlas-mini", model_id: "demo-scene-atlas", tier: "standard" },
  ],
  modelFetch: demoFetchedModelIds,
  fetchPreview: "models",
};

const listEmpty: PresetDefinition = {
  id: "list-empty",
  label: "列表空结果",
  summary: "模型列表尚未获取（空列表）；点击获取仍返回 5 个模型",
  upstreamDraft: draft,
  modelFetch: demoFetchedModelIds,
  fetchPreview: "idle",
};

const plain: PresetDefinition = {
  id: "default",
  label: "默认",
  summary: "场景的默认数据与 mock 行为",
};

const priceUpdates: PresetDefinition = {
  id: "update-available",
  label: "有价格更新",
  summary: "远程快照有 1 个可更新模型；价格源卡片显示站内提醒，确认抽屉默认全选",
};

const proxyPlain: PresetDefinition = {
  id: "default",
  label: "默认全量",
  summary: "2 个订阅与 6 个出站代理：成功、失败、停用、只读订阅节点和 missing 节点全覆盖",
  proxyData: "full",
};

const proxyEmpty: PresetDefinition = {
  id: "empty",
  label: "空状态",
  summary: "没有订阅和出站代理；检查两个空状态、创建入口和批量导入入口",
  proxyData: "empty",
};

const proxySubscriptionsOnly: PresetDefinition = {
  id: "subscriptions-only",
  label: "仅订阅（0 节点）",
  summary: "订阅已保存但尚未刷新出节点；出站代理区为空，检查节点计数与删除约束",
  proxyData: "subscriptions-only",
};

const proxyFailures: PresetDefinition = {
  id: "failures",
  label: "刷新失败与降级",
  summary: "订阅连续失败；出站代理含 degraded 与 missing，检查错误、不可用和等待重现",
  proxyData: "failures",
};

const proxyManualOnly: PresetDefinition = {
  id: "manual-only",
  label: "仅手工出站代理",
  summary: "没有订阅，只保留手工出站代理；检查编辑、测试、启停和删除",
  proxyData: "manual-only",
};

const proxyAllDisabled: PresetDefinition = {
  id: "all-disabled",
  label: "全部停用",
  summary: "订阅与出站代理全部停用；检查无计划刷新、启用入口和有效状态",
  proxyData: "all-disabled",
};

const liveActive: PresetDefinition = {
  id: "active",
  label: "默认活跃",
  summary: "持续产生在途与终态事件，所有区域实时更新",
};

const liveFast: PresetDefinition = {
  id: "fast",
  label: "快速到达",
  summary: "每秒一条在途请求、每 3 秒 2 条终态记录；验证插入阻尼与压入动效",
};

const liveSlow: PresetDefinition = {
  id: "slow",
  label: "慢速到达",
  summary: "约每 8 秒一条新请求；验证单行插入与 500ms 计时节拍",
};

const liveEmpty: PresetDefinition = {
  id: "empty",
  label: "无请求",
  summary: "当前范围没有请求：空态与零值读数，不绘制伪造事件",
};

const liveStale: PresetDefinition = {
  id: "stale",
  label: "陈旧",
  summary: "快照后只有心跳；超过 10 秒标记 stale，保留上次快照时间",
};

const liveOffline: PresetDefinition = {
  id: "offline",
  label: "离线",
  summary: "快照后模拟断线，按退避重连并显示缓存快照",
};

const liveTopicUnavailable: PresetDefinition = {
  id: "topic-unavailable",
  label: "topic 不可用",
  summary: "错误原因与出站代理两个 topic 单独失败，其他区域继续更新",
};

const liveManyConversations: PresetDefinition = {
  id: "many-conversations",
  label: "多会话",
  summary: "约 60 个实时会话，验证排序、展开与加载更多上限",
};

const liveCoreUnreachable: PresetDefinition = {
  id: "core-unreachable",
  label: "core 不可达",
  summary: "实例心跳缺失、在途不可读取；其他用量继续刷新",
};

const liveEgressDegraded: PresetDefinition = {
  id: "egress-degraded",
  label: "代理退化",
  summary: "一个出站代理档案退化，绑定上游没有候选且不回退直连",
};

export const livePresets: readonly PresetDefinition[] = [
  liveActive,
  liveFast,
  liveSlow,
  liveEmpty,
  liveStale,
  liveOffline,
  liveTopicUnavailable,
  liveManyConversations,
  liveCoreUnreachable,
  liveEgressDegraded,
];

const coresThreeActive: PresetDefinition = {
  id: "three-active",
  label: "三版本三实例",
  summary:
    "异常态：遗留 1.1.0 实例 + 暂停中的 1.2.0/1.3.0 切流；三个活跃版本、三个活跃实例、三条轨道。",
};

export const presets: Record<SceneId, readonly PresetDefinition[]> = {
  overview: [plain],
  live: livePresets,
  records: livePresets,
  analytics: livePresets,
  operations: livePresets,
  "live-conversation": [plain],
  "live-upstream": [plain],
  requests: [plain],
  models: [plain],
  "models-edit": [plain],
  upstreams: [plain],
  "upstreams-model": [plain],
  "upstreams-new": [
    modelFetch,
    bindingConflict,
    missingUpstream,
    listEmpty,
    fetchEmpty,
    fetchError,
  ],
  "upstreams-edit": [modelFetch, missingUpstream, listEmpty, fetchEmpty, fetchError],
  keys: [plain],
  "access-keys": [plain],
  cores: [plain, coresThreeActive],
  "core-deployments": [plain],
  "system-api-keys": [plain],
  proxy: [
    proxyPlain,
    proxyEmpty,
    proxySubscriptionsOnly,
    proxyFailures,
    proxyManualOnly,
    proxyAllDisabled,
  ],
  "proxy-new": [plain],
  "proxy-edit": [plain],
  "proxy-egress-new": [plain],
  "proxy-egress-edit": [plain],
  "proxy-import": [plain],
  tasks: [plain],
  features: [plain],
  prices: [plain, priceUpdates],
  settings: [plain],
  "session-expired": [plain],
};

export function presetsFor(scene: SceneId): readonly PresetDefinition[] {
  return presets[scene];
}

export function defaultPreset(scene: SceneId): string {
  return presets[scene][0].id;
}

export function isPresetId(scene: SceneId, value: string | null | undefined): boolean {
  return presets[scene].some((preset) => preset.id === value);
}

export function presetFor(scene: SceneId, id: string): PresetDefinition {
  return presets[scene].find((preset) => preset.id === id) ?? presets[scene][0];
}

/**
 * Scene owning a demo sub-path, so a deep link without `?demo=` still lands on
 * the page it names instead of snapping back to the default scene.
 */
interface SceneTarget {
  pattern: string;
  query?: URLSearchParams;
  hash?: string;
}

function sceneTarget(scene: SceneId): SceneTarget {
  const [beforeHash, hash] = (scenes[scene].match ?? scenes[scene].path).split("#");
  const [pattern, ...queryParts] = beforeHash.split("?");
  const queryString = queryParts.join("?");
  return { pattern, query: queryString ? new URLSearchParams(queryString) : undefined, hash };
}

export function scenePathMatches(scene: SceneId, pathname: string, hash = ""): boolean {
  const path = demoRoutePath(pathname);
  // The recycle bin is a sub-page of the Upstreams scene, not a separate scene.
  // Keeping it in the Upstreams family preserves a direct /upstreams/trash link
  // while the page itself remains a production route.
  if (scene === "upstreams" && path === "/upstreams/trash") return true;
  // The access keys page absorbed these two old paths; keep demo deep links
  // working while the production router redirects them to the new anchors.
  if (scene === "system-api-keys" && path === "/system/api-keys") return true;
  if (scene === "keys" && path === "/system/downstream-keys") return true;
  // The HUB handoff page is the same form scene without the list around it.
  if (scene === "upstreams-new" && path === "/upstreams/hub-handoff/new") return true;
  // The upstream detail page lives at `/upstreams/:upstream_id/:tab` and its
  // bare `/upstreams/:upstream_id` URL redirects to the conversations tab.
  // Reserved management paths keep their own scenes.
  if (scene === "live-upstream") {
    if (/^\/live\/upstreams\/[^/]+$/.test(path)) return true;
    if (
      /^\/upstreams\/[^/]+$/.test(path) &&
      path !== "/upstreams/new" &&
      path !== "/upstreams/trash"
    )
      return true;
    // `/settings` and the retired `/edit` belong to the settings scene; the
    // HUB handoff page shares the same path depth but is not an upstream id.
    return /^\/upstreams\/(?!hub-handoff\/)[^/]+\/(?!settings$|edit$)[^/]+$/.test(path);
  }
  if (scene === "upstreams-edit" && /^\/upstreams\/hub-handoff\/[^/]+\/edit$/.test(path))
    return true;
  // Legacy `/upstreams/:id/edit` redirects to the settings tab.
  if (scene === "upstreams-edit" && /^\/upstreams\/[^/]+\/edit$/.test(path)) return true;
  const target = sceneTarget(scene);
  if (!matchPath(target.pattern, path)) return false;
  return target.hash ? hash === `#${target.hash}` : true;
}

export function sceneForPath(pathname: string, hash = "", search = ""): SceneId | undefined {
  // Hash-scoped scenes (e.g. the price section of System → 模型) share a pathname
  // with their host page, so they must win before a generic scene claims it.
  const scoped = sceneIds.find(
    (id) => sceneTarget(id).hash && scenePathMatches(id, pathname, hash),
  );
  if (scoped) return scoped;
  // Query-scoped scenes (上游档位看板, 记录历史) share a pathname with their
  // list host. Match their declared query first so a pathname family fallback
  // does not always resolve to the first scene in registry order.
  const params = new URLSearchParams(search);
  const queried = sceneIds.find((id) => {
    const target = sceneTarget(id);
    if (!target.query || !scenePathMatches(id, pathname, hash)) return false;
    for (const [key, value] of target.query) if (params.get(key) !== value) return false;
    return true;
  });
  if (queried) return queried;
  // A route family match (e.g. `/upstreams/:id/:tab`) can overlap a more
  // specific concrete tab (e.g. `/upstreams/:id/settings`). Prefer the match
  // with more literal path segments so the specialized scene wins.
  const specificity = (id: SceneId) =>
    sceneTarget(id)
      .pattern.split("/")
      .filter((part) => part && !part.startsWith(":")).length;
  return sceneIds
    .filter((id) => scenePathMatches(id, pathname, hash))
    .sort((left, right) => specificity(right) - specificity(left))[0];
}
