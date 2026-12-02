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
  "requests",
  "models",
  "models-edit",
  "upstreams",
  "upstreams-new",
  "upstreams-edit",
  "keys",
  "cores",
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

/** Matches `fixtureId("upstream", 0)`; the edit scene needs a concrete URL. */
export const demoUpstreamId = "demo-scene-upstream-1";

export const scenes: Record<SceneId, SceneDefinition> = {
  overview: { label: "总览", path: "/", summary: "用量、趋势与核心状态" },
  live: { label: "实时", path: "/live", summary: "实时通道、在途请求与运行态" },
  requests: { label: "请求", path: "/requests", summary: "含失败样本的请求列表" },
  models: { label: "模型", path: "/system/models", summary: "系统模型清单与启停" },
  "models-edit": {
    label: "编辑模型",
    path: "/system/models/demo-scene-atlas/edit",
    match: "/system/models/:model_id/edit",
    summary: "模型元数据与全局价格时间轴",
  },
  upstreams: { label: "Upstreams", path: "/upstreams", summary: "上游列表与连通性测试" },
  "upstreams-new": { label: "创建上游", path: "/upstreams/new", summary: "创建上游抽屉" },
  "upstreams-edit": {
    label: "编辑上游",
    path: `/upstreams/${demoUpstreamId}/edit`,
    match: "/upstreams/:upstream_id/edit",
    summary: "编辑上游抽屉；默认打开 Atlas 演示上游",
  },
  keys: { label: "Downstream Keys", path: "/keys", summary: "下游访问凭据" },
  cores: { label: "Cores", path: "/system/cores", summary: "部署进度与核心实例" },
  features: { label: "功能", path: "/system/features", summary: "产品功能开关" },
  prices: { label: "价格", path: "/system/models#prices", summary: "价格档案与价格同步" },
  settings: { label: "设置", path: "/system/settings", summary: "认证与 OIDC 配置" },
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
  /** Seed for the create-upstream form. */
  upstreamDraft?: UpstreamDraft;
  /** How the mock `/v1/models` probe answers on this scene + preset. */
  modelFetch?: readonly string[] | "empty" | "error";
  /** Initial fetch display; a later click still calls the mock above. */
  fetchPreview?: "models" | "empty" | "error" | "idle";
  /** Explicit seeded list, used when a preview must omit an existing binding. */
  fetchPreviewModels?: readonly string[];
  /** Seed local bindings for the create drawer so missing-upstream is visible. */
  upstreamModels?: readonly Capability[];
}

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
  base_url: "https://fetch-demo-scene.invalid/v1",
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
  upstreamModels: [{ upstream_model_id: "atlas-1", model_id: "demo-scene-atlas", enabled: true }],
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
    { upstream_model_id: "demo-scene-atlas", model_id: "demo-scene-atlas", enabled: true },
    { upstream_model_id: "demo-scene-atlas-mini", model_id: "demo-scene-atlas", enabled: true },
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

const liveActive: PresetDefinition = {
  id: "active",
  label: "默认活跃",
  summary: "持续产生在途与终态事件，所有区域实时更新",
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
  liveEmpty,
  liveStale,
  liveOffline,
  liveTopicUnavailable,
  liveManyConversations,
  liveCoreUnreachable,
  liveEgressDegraded,
];

export const presets: Record<SceneId, readonly PresetDefinition[]> = {
  overview: [plain],
  live: livePresets,
  requests: [plain],
  models: [plain],
  "models-edit": [plain],
  upstreams: [plain],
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
  cores: [plain],
  features: [plain],
  prices: [plain],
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
function sceneTarget(scene: SceneId): { pattern: string; hash?: string } {
  const [pattern, hash] = (scenes[scene].match ?? scenes[scene].path).split("#");
  return { pattern, hash };
}

export function scenePathMatches(scene: SceneId, pathname: string, hash = ""): boolean {
  const target = sceneTarget(scene);
  if (!matchPath(target.pattern, demoRoutePath(pathname))) return false;
  return target.hash ? hash === `#${target.hash}` : true;
}

export function sceneForPath(pathname: string, hash = ""): SceneId | undefined {
  // Hash-scoped scenes (e.g. the price section of System → 模型) share a pathname
  // with their host page, so they must win before a generic scene claims it.
  const scoped = sceneIds.find(
    (id) => sceneTarget(id).hash && scenePathMatches(id, pathname, hash),
  );
  return scoped ?? sceneIds.find((id) => scenePathMatches(id, pathname, hash));
}
