/**
 * Explicit flow state machine (REQ-HUB-010). Plain reducer: every transition is
 * pure, illegal transitions throw, and HUB LLM Key plaintext is dropped as soon
 * as the upstream is created.
 */
import type { FlowErrorInfo } from "./ports";
import type { HubListing } from "./market";
import type { UpstreamTier } from "./schemas";

export type FlowStage =
  | "selected"
  | "key_created"
  | "key_imported"
  | "profile_pinned"
  | "models_selected"
  | "upstream_created"
  | "failed"
  | "archived"
  | "needs_cleanup";

export interface FlowKey {
  id: string;
  name: string;
  projectId: string | null;
  /** Plaintext HUB LLM Key; memory only, never persisted or sent to HUB metadata. */
  plaintext: string | null;
  imported: boolean;
}

export interface ModelBinding {
  upstreamModelId: string;
  modelId: string;
  /** Binding tier override; null or omitted inherits the upstream tier. */
  tier?: UpstreamTier | null;
}

export type RetryKind = "create" | "models" | "upstream";

export interface RetainedContext {
  listing: HubListing | null;
  projectId: string;
  modelIds: string[];
  key: FlowKey | null;
  candidates: string[] | null;
  bindings: ModelBinding[] | null;
}

export type FlowState =
  | { stage: "selected"; listing: HubListing; projectId: string; modelIds: string[] }
  | {
      stage: "key_created";
      listing: HubListing;
      projectId: string;
      modelIds: string[];
      key: FlowKey;
    }
  | {
      stage: "profile_pinned";
      listing: HubListing;
      projectId: string;
      modelIds: string[];
      key: FlowKey;
      candidates: string[] | null;
    }
  | {
      stage: "key_imported";
      listing: HubListing | null;
      projectId: string;
      key: FlowKey;
      candidates: string[] | null;
    }
  | {
      stage: "models_selected";
      listing: HubListing | null;
      projectId: string;
      modelIds: string[];
      key: FlowKey;
      candidates: string[];
      bindings: ModelBinding[];
    }
  | {
      stage: "upstream_created";
      upstreamId: string;
      upstreamName: string;
      adopted: boolean;
      keyId: string;
      keyName: string;
      imported: boolean;
      bindings: ModelBinding[];
    }
  | {
      stage: "failed";
      failure: FlowFailure;
      retained: RetainedContext;
      canRetry: RetryKind | null;
      archiveRequired: boolean;
    }
  | { stage: "archived"; keyId: string; keyName: string; reason: string }
  | { stage: "needs_cleanup"; keyId: string | null; keyName: string | null; reason: string };

export interface FlowFailure extends FlowErrorInfo {
  stage: FlowStage;
}

export class FlowTransitionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FlowTransitionError";
  }
}

export type FlowEvent =
  | { type: "SELECT_LISTING"; listing: HubListing; projectId: string; modelIds: string[] }
  | { type: "KEY_CREATED"; key: FlowKey }
  | { type: "KEY_CREATE_FAILED"; error: FlowErrorInfo }
  | { type: "PROFILE_PINNED" }
  | { type: "PIN_FAILED"; error: FlowErrorInfo }
  | {
      type: "KEY_IMPORTED";
      key: FlowKey;
      projectId: string;
      listing: HubListing | null;
    }
  | { type: "CANDIDATES_LOADED"; models: string[] }
  | { type: "MODELS_FAILED"; error: FlowErrorInfo }
  | { type: "MODELS_SELECTED"; bindings: ModelBinding[] }
  | {
      type: "UPSTREAM_CREATED";
      upstreamId: string;
      upstreamName: string;
      adopted: boolean;
    }
  | {
      type: "HANDOFF_UPSTREAM_CREATED";
      upstreamId: string;
      upstreamName: string;
      adopted: boolean;
      bindings: ModelBinding[];
    }
  | { type: "UPSTREAM_FAILED"; error: FlowErrorInfo }
  | { type: "RETRY_CREATE" }
  | { type: "RETRY_MODELS" }
  | { type: "RETRY_UPSTREAM" }
  | { type: "ARCHIVED"; keyId: string; keyName: string; reason: string }
  | { type: "NEEDS_CLEANUP"; keyId: string | null; keyName: string | null; reason: string }
  | { type: "RESET" };

function fail(message: string): never {
  throw new FlowTransitionError(message);
}

function stageOf(state: FlowState | null): string {
  return state ? state.stage : "empty";
}

function requireStage<S extends FlowStage>(
  state: FlowState | null,
  expected: S,
  event: FlowEvent,
): Extract<FlowState, { stage: S }> {
  if (!state || state.stage !== expected) {
    fail(`步骤 ${event.type} 不能从 ${stageOf(state)} 执行。`);
  }
  return state as Extract<FlowState, { stage: S }>;
}

function requireText(value: string, label: string): string {
  const text = value.trim();
  if (!text) fail(`${label}不能为空。`);
  return text;
}

function uniqueIds(values: string[], label: string): string[] {
  const cleaned = values.map((value) => requireText(value, label));
  if (new Set(cleaned).size !== cleaned.length) fail(`${label}不能重复。`);
  return cleaned;
}

export function currentKey(state: FlowState | null): FlowKey | null {
  if (!state) return null;
  switch (state.stage) {
    case "key_created":
    case "profile_pinned":
    case "key_imported":
    case "models_selected":
      return state.key;
    case "failed":
      return state.retained.key;
    default:
      return null;
  }
}

export function retainsPlaintext(state: FlowState | null): boolean {
  return currentKey(state)?.plaintext != null;
}

function retainedFrom(state: {
  listing: HubListing | null;
  projectId: string;
  modelIds?: string[];
  key: FlowKey | null;
  candidates?: string[] | null;
  bindings?: ModelBinding[] | null;
}): RetainedContext {
  return {
    listing: state.listing,
    projectId: state.projectId,
    modelIds: state.modelIds ?? [],
    key: state.key,
    candidates: state.candidates ?? null,
    bindings: state.bindings ?? null,
  };
}

function failureEvent(stage: FlowStage, error: FlowErrorInfo): FlowFailure {
  return { ...error, stage };
}

function assertBindings(state: { candidates: string[] | null }, bindings: ModelBinding[]): ModelBinding[] {
  if (bindings.length === 0) fail("至少选择一个模型绑定。");
  const upstreamIds = uniqueIds(
    bindings.map((binding) => binding.upstreamModelId),
    "上游模型",
  );
  uniqueIds(
    bindings.map((binding) => binding.modelId),
    "系统模型",
  );
  const candidates = new Set(state.candidates ?? []);
  const unknown = upstreamIds.filter((modelId) => !candidates.has(modelId));
  if (unknown.length > 0) fail(`模型 ${unknown.join(", ")} 不在本次发现结果中。`);
  return bindings;
}

function listingKeyState(state: FlowState | null): {
  listing: HubListing;
  projectId: string;
  modelIds: string[];
  key: FlowKey;
} | null {
  if (!state) return null;
  if (state.stage === "key_created" || state.stage === "profile_pinned") {
    return {
      listing: state.listing,
      projectId: state.projectId,
      modelIds: state.modelIds,
      key: state.key,
    };
  }
  return null;
}

export function flowReducer(state: FlowState | null, event: FlowEvent): FlowState | null {
  switch (event.type) {
    case "SELECT_LISTING": {
      if (
        state &&
        (retainsPlaintext(state) || state.stage === "failed" || state.stage === "needs_cleanup")
      ) {
        fail("当前流程仍有 HUB LLM Key 或未完成的步骤，先结束它再选择新的 listing。");
      }
      const modelIds = uniqueIds(event.modelIds, "模型 ID");
      if (modelIds.length === 0) fail("至少选择一个要固定到 profile 的模型。");
      return {
        stage: "selected",
        listing: event.listing,
        projectId: requireText(event.projectId, "项目 ID"),
        modelIds,
      };
    }

    case "KEY_CREATED": {
      const selected = requireStage(state, "selected", event);
      const key = event.key;
      if (key.imported) fail("创建路径不能携带导入 Key。");
      requireText(key.id, "HUB LLM Key ID");
      requireText(key.name, "HUB LLM Key 名称");
      requireText(key.plaintext ?? "", "HUB LLM Key 明文");
      return {
        stage: "key_created",
        listing: selected.listing,
        projectId: selected.projectId,
        modelIds: selected.modelIds,
        key,
      };
    }

    case "KEY_CREATE_FAILED": {
      const selected = requireStage(state, "selected", event);
      return {
        stage: "failed",
        failure: failureEvent("key_created", event.error),
        retained: retainedFrom({
          listing: selected.listing,
          projectId: selected.projectId,
          modelIds: selected.modelIds,
          key: null,
        }),
        canRetry: "create",
        archiveRequired: false,
      };
    }

    case "PROFILE_PINNED": {
      const created = listingKeyState(requireStage(state, "key_created", event));
      if (!created) fail("缺少创建的 Key 上下文。");
      return { stage: "profile_pinned", ...created, candidates: null };
    }

    case "PIN_FAILED": {
      const created = listingKeyState(requireStage(state, "key_created", event));
      if (!created) fail("缺少创建的 Key 上下文。");
      return {
        stage: "failed",
        failure: failureEvent("key_created", event.error),
        retained: retainedFrom({
          listing: created.listing,
          projectId: created.projectId,
          modelIds: created.modelIds,
          key: { ...created.key, plaintext: null },
        }),
        canRetry: null,
        archiveRequired: true,
      };
    }

    case "KEY_IMPORTED": {
      if (state && (retainsPlaintext(state) || state.stage === "failed" || state.stage === "needs_cleanup")) {
        fail("当前流程仍有未清除的 Key 明文或未完成的清理。");
      }
      const key = event.key;
      if (!key.imported) fail("导入路径必须标记 imported。");
      requireText(key.id, "HUB LLM Key ID");
      requireText(key.name, "HUB LLM Key 名称");
      requireText(key.plaintext ?? "", "HUB LLM Key 明文");
      return {
        stage: "key_imported",
        listing: event.listing,
        projectId: requireText(event.projectId, "项目 ID"),
        key,
        candidates: null,
      };
    }

    case "CANDIDATES_LOADED": {
      if (!state || (state.stage !== "profile_pinned" && state.stage !== "key_imported")) {
        fail(`模型发现结果不能应用到 ${stageOf(state)}。`);
      }
      const models = uniqueIds(event.models, "模型 ID");
      if (models.length === 0) fail("上游没有返回任何模型，无法继续。");
      return { ...state, candidates: models };
    }

    case "MODELS_FAILED": {
      if (!state || (state.stage !== "profile_pinned" && state.stage !== "key_imported")) {
        fail(`模型发现失败不能从 ${stageOf(state)} 记录。`);
      }
      return {
        stage: "failed",
        failure: failureEvent(state.stage, event.error),
        retained: retainedFrom({ ...state, bindings: null }),
        canRetry: "models",
        archiveRequired: !state.key.imported,
      };
    }

    case "MODELS_SELECTED": {
      if (!state || (state.stage !== "profile_pinned" && state.stage !== "key_imported")) {
        fail(`模型选择不能从 ${stageOf(state)} 提交。`);
      }
      const bindings = assertBindings(state, event.bindings);
      return {
        stage: "models_selected",
        listing: state.listing,
        projectId: state.projectId,
        modelIds: state.stage === "profile_pinned" ? state.modelIds : [],
        key: state.key,
        candidates: state.candidates ?? [],
        bindings,
      };
    }

    case "UPSTREAM_CREATED": {
      const selected = requireStage(state, "models_selected", event);
      return {
        stage: "upstream_created",
        upstreamId: requireText(event.upstreamId, "上游 ID"),
        upstreamName: requireText(event.upstreamName, "上游名称"),
        adopted: event.adopted,
        keyId: selected.key.id,
        keyName: selected.key.name,
        imported: selected.key.imported,
        bindings: selected.bindings,
      };
    }

    case "HANDOFF_UPSTREAM_CREATED": {
      if (!state || (state.stage !== "profile_pinned" && state.stage !== "key_imported")) {
        fail(`上游创建结果不能应用到 ${stageOf(state)}。`);
      }
      if (event.bindings.length === 0) fail("至少选择一个模型绑定。");
      return {
        stage: "upstream_created",
        upstreamId: requireText(event.upstreamId, "上游 ID"),
        upstreamName: requireText(event.upstreamName, "上游名称"),
        adopted: event.adopted,
        keyId: state.key.id,
        keyName: state.key.name,
        imported: state.key.imported,
        bindings: event.bindings,
      };
    }

    case "UPSTREAM_FAILED": {
      const selected = requireStage(state, "models_selected", event);
      return {
        stage: "failed",
        failure: failureEvent("models_selected", event.error),
        retained: retainedFrom(selected),
        canRetry: "upstream",
        archiveRequired: !selected.key.imported,
      };
    }

    case "RETRY_CREATE": {
      const failed = requireStage(state, "failed", event);
      if (failed.canRetry !== "create" || !failed.retained.listing) fail("没有可重试的创建步骤。");
      return {
        stage: "selected",
        listing: failed.retained.listing,
        projectId: failed.retained.projectId,
        modelIds: failed.retained.modelIds,
      };
    }

    case "RETRY_MODELS": {
      const failed = requireStage(state, "failed", event);
      if (failed.canRetry !== "models" || !failed.retained.key) fail("没有可重试的模型发现步骤。");
      const key = failed.retained.key;
      if (key.imported) {
        return {
          stage: "key_imported",
          listing: failed.retained.listing,
          projectId: failed.retained.projectId,
          key,
          candidates: null,
        };
      }
      if (!failed.retained.listing) fail("缺少 listing 上下文。");
      return {
        stage: "profile_pinned",
        listing: failed.retained.listing,
        projectId: failed.retained.projectId,
        modelIds: failed.retained.modelIds,
        key,
        candidates: null,
      };
    }

    case "RETRY_UPSTREAM": {
      const failed = requireStage(state, "failed", event);
      if (failed.canRetry !== "upstream" || !failed.retained.key || !failed.retained.bindings) {
        fail("没有可重试的上游创建步骤。");
      }
      return {
        stage: "models_selected",
        listing: failed.retained.listing,
        projectId: failed.retained.projectId,
        modelIds: failed.retained.modelIds,
        key: failed.retained.key,
        candidates: failed.retained.candidates ?? [],
        bindings: failed.retained.bindings,
      };
    }

    case "ARCHIVED": {
      const archivable =
        state?.stage === "failed" ||
        state?.stage === "needs_cleanup" ||
        state?.stage === "key_created" ||
        state?.stage === "profile_pinned" ||
        state?.stage === "models_selected";
      if (!archivable) {
        fail(`归档结果不能从 ${stageOf(state)} 记录。`);
      }
      return {
        stage: "archived",
        keyId: requireText(event.keyId, "HUB LLM Key ID"),
        keyName: requireText(event.keyName, "HUB LLM Key 名称"),
        reason: event.reason,
      };
    }

    case "NEEDS_CLEANUP": {
      const cleanupable =
        state?.stage === "failed" ||
        state?.stage === "needs_cleanup" ||
        state?.stage === "key_created" ||
        state?.stage === "profile_pinned" ||
        state?.stage === "models_selected";
      if (!cleanupable) {
        fail(`人工清理状态不能从 ${stageOf(state)} 进入。`);
      }
      return {
        stage: "needs_cleanup",
        keyId: event.keyId,
        keyName: event.keyName,
        reason: event.reason,
      };
    }

    case "RESET": {
      if (
        state &&
        state.stage !== "selected" &&
        state.stage !== "upstream_created" &&
        state.stage !== "archived" &&
        state.stage !== "needs_cleanup"
      ) {
        const key = currentKey(state);
        if (key && !key.imported) {
          fail("脚本创建的 HUB LLM Key 必须先归档，才能结束流程。");
        }
      }
      return null;
    }
  }
}

type Listener = () => void;

export class FlowStore {
  private state: FlowState | null = null;
  private readonly listeners = new Set<Listener>();

  readonly getState = (): FlowState | null => this.state;

  readonly subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  dispatch(event: FlowEvent): FlowState | null {
    const next = flowReducer(this.state, event);
    this.state = next;
    for (const listener of this.listeners) listener();
    return next;
  }
}
