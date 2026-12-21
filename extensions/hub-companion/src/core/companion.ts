/**
 * Create/import orchestration. Enforces the ordering the spec depends on:
 * Key creation → profile pin → model discovery → token-ne upstream write.
 * Plaintext never leaves this object except in the token-ne JSON body.
 */
import { CompanionError, toCompanionError } from "./errors";
import {
  currentKey,
  FlowStore,
  FlowTransitionError,
  retainsPlaintext,
  type FlowEvent,
  type FlowKey,
  type FlowState,
  type ModelBinding,
} from "./flow";
import type { HubClient } from "./hub-client";
import type { TokenNeClient } from "./tokenne-client";
import { hubKeyName, sequencedName, upstreamName } from "./names";
import { UPSTREAM_BASE_URL } from "../userscript/metadata";
import type { HubListing } from "./market";
import type { DiagnosticsSink } from "./ports";
import type {
  CreatedHubKey,
  EgressSelection,
  HubKey,
  TokenNeUpstream,
  UpstreamTier,
} from "./schemas";

/** Profile created/pinned on a HUB LLM Key before it can reach token-ne. */
export const PINNED_PROFILE_NAME = "hub-companion";

export interface CompanionDeps {
  hub: HubClient;
  tokenne: TokenNeClient;
  store: FlowStore;
  /** HUB compatibility gate; writes stay blocked on unverified HUB versions. */
  writeAllowed: () => boolean;
  diagnostics?: DiagnosticsSink;
}

export interface ImportRequest {
  keyId: string;
  keyName: string;
  projectId: string;
  plaintext: string;
  listing: HubListing | null;
}

export type WireProtocol = "openai_chat_completions" | "openai_responses";
export type RequestCompressionAlgorithm = "follow" | "identity" | "gzip" | "deflate" | "zstd";

export interface UpstreamHandoffDraft {
  name: string;
  base_url: string;
  enabled: boolean;
  tier?: UpstreamTier;
  models: ModelBinding[];
  wire_protocol?: WireProtocol | null;
  request_compression_algorithm?: RequestCompressionAlgorithm | null;
  egress_proxy_ids?: string[];
  egress_selection?: EgressSelection;
  connect_timeout_ms?: number;
  first_byte_timeout_ms?: number;
  idle_timeout_ms?: number;
  image_max_attempts?: number;
}

/** Channels a listing points at; the key profile is pinned to exactly these. */
function channelIdsFor(listing: HubListing | null): string[] {
  const ids = listing?.channelIds ?? [];
  return [...new Set(ids.map((id) => id.trim()).filter((id) => id.length > 0))];
}

function asCompanionError(error: unknown, source: "hub" | "tokenne" | "flow"): CompanionError {
  if (error instanceof FlowTransitionError) {
    return new CompanionError("flow", "validation", error.message);
  }
  return toCompanionError(error, source);
}
/** Name collisions are retried with the next sequence; the hub_key_id one is not. */
function isUpstreamNameConflict(error: CompanionError): boolean {
  return error.status === 422 && error.message.includes("upstream_name_taken");
}

export class Companion {
  /** Planned name of an in-flight create; kept across retries so a timed-out create is not duplicated. */
  private pendingKeyName: string | null = null;
  private creating = false;

  constructor(private readonly deps: CompanionDeps) {}

  readonly getState = (): FlowState | null => this.deps.store.getState();
  readonly subscribe = (listener: () => void): (() => void) => this.deps.store.subscribe(listener);

  private dispatch(event: FlowEvent): void {
    try {
      this.deps.store.dispatch(event);
    } catch (error) {
      throw asCompanionError(error, "flow");
    }
  }

  private guardWrite(action: string): void {
    if (!this.deps.writeAllowed()) {
      throw new CompanionError(
        "flow",
        "version",
        `${action}已阻止：HUB 版本不在支持范围或尚未确认（仅支持 0.9.x）。`,
      );
    }
  }

  selectListing(listing: HubListing, projectId: string, modelIds: string[]): void {
    this.dispatch({ type: "SELECT_LISTING", listing, projectId, modelIds });
    this.pendingKeyName = null;
  }

  /** Ends a flow that holds no unarchived script-created Key. */
  reset(): void {
    this.dispatch({ type: "RESET" });
    this.pendingKeyName = null;
  }

  async createKeyAndPin(): Promise<void> {
    if (this.creating) {
      throw new CompanionError("flow", "conflict", "HUB LLM Key 创建已在进行中，请等待当前请求完成。");
    }
    this.creating = true;
    try {
      await this.createKeyAndPinUnlocked();
    } finally {
      this.creating = false;
    }
  }

  private async createKeyAndPinUnlocked(): Promise<void> {
    this.guardWrite("创建 HUB LLM Key");
    const state = this.deps.store.getState();
    if (!state || state.stage !== "selected") {
      throw new CompanionError("flow", "validation", "请先从市场选择一个 listing。");
    }
    const { listing, projectId, modelIds } = state;
    let existingKeys: HubKey[];
    try {
      existingKeys = await this.deps.hub.listKeys();
    } catch (error) {
      throw asCompanionError(error, "hub");
    }
    const existingNames = new Set(existingKeys.map((key) => key.name));
    if (this.pendingKeyName && existingNames.has(this.pendingKeyName)) {
      const uncertain = new CompanionError(
        "hub",
        "conflict",
        `上次创建的结果未知，且 HUB 已存在同名 Key「${this.pendingKeyName}」。请在 HUB 中核对并归档该 Key，再重新开始流程；脚本不会创建第二个同名 Key。`,
      );
      this.dispatch({ type: "KEY_CREATE_FAILED", error: uncertain.toInfo() });
      throw uncertain;
    }
    // A retry reuses the exact planned name so a timed-out create is never
    // duplicated; a fresh create takes the next free `token-ne/<channel>_<n>`.
    const name = this.pendingKeyName ?? hubKeyName(listing.name, existingNames);
    this.pendingKeyName = name;

    let created: CreatedHubKey;
    try {
      created = await this.deps.hub.createKey({ name, projectId });
    } catch (error) {
      const mapped = asCompanionError(error, "hub");
      this.dispatch({ type: "KEY_CREATE_FAILED", error: mapped.toInfo() });
      throw mapped;
    }
    if (this.deps.store.getState() !== state) {
      this.pendingKeyName = null;
      await this.archiveDetached(
        created.id,
        created.name,
        "流程在 Key 创建期间已更改，已归档新建的 HUB LLM Key。",
      );
      throw new CompanionError(
        "flow",
        "conflict",
        "HUB LLM Key 创建完成前流程已被更改；已归档新建的 Key，请在 HUB 中核对。",
      );
    }
    if (created.name !== name) {
      const mismatch = new CompanionError(
        "hub",
        "schema",
        `HUB 返回的 Key 名称与请求不一致（请求 ${name}，返回 ${created.name}）；未继续固定 profile。`,
      );
      this.dispatch({ type: "KEY_CREATE_FAILED", error: mismatch.toInfo() });
      await this.archiveWithOutcome(
        created.id,
        created.name,
        "HUB 返回的名称与请求不一致，已归档新建的 HUB LLM Key。",
      );
      throw mismatch;
    }
    this.pendingKeyName = null;
    this.deps.diagnostics?.add("info", `HUB LLM Key 已创建 name=${created.name}`);
    this.dispatch({
      type: "KEY_CREATED",
      key: { id: created.id, name: created.name, projectId, plaintext: created.plaintext, imported: false },
    });

    try {
      await this.deps.hub.pinProfile({
        keyId: created.id,
        profileName: PINNED_PROFILE_NAME,
        modelIds,
        channelIds: channelIdsFor(state.listing),
      });
      this.dispatch({ type: "PROFILE_PINNED" });
    } catch (error) {
      const mapped = asCompanionError(error, "hub");
      this.dispatch({ type: "PIN_FAILED", error: mapped.toInfo() });
      await this.archiveWithOutcome(
        created.id,
        created.name,
        "profile 固定失败，已归档新建的 HUB LLM Key。",
      );
      throw mapped;
    }
    await this.discoverModels();
  }

  async importKey(input: ImportRequest): Promise<void> {
    this.guardWrite("导入 HUB LLM Key");
    const state = this.deps.store.getState();
    if (
      state &&
      (retainsPlaintext(state) || state.stage === "failed" || state.stage === "needs_cleanup")
    ) {
      throw new CompanionError(
        "flow",
        "validation",
        "当前流程仍有未清除的 Key 明文或未完成的清理，请先结束当前流程。",
      );
    }
    const key: FlowKey = {
      id: input.keyId.trim(),
      name: input.keyName.trim(),
      projectId: input.projectId.trim(),
      plaintext: input.plaintext.trim(),
      imported: true,
    };
    this.dispatch({
      type: "KEY_IMPORTED",
      key,
      projectId: input.projectId,
      listing: input.listing,
    });
    await this.discoverModels();
  }

  async discoverModels(): Promise<string[]> {
    const state = this.deps.store.getState();
    const key = currentKey(state);
    if (!state || (state.stage !== "profile_pinned" && state.stage !== "key_imported") || !key) {
      throw new CompanionError("flow", "validation", "当前步骤不允许发现模型。");
    }
    if (!key.plaintext) {
      throw new CompanionError("flow", "validation", "HUB LLM Key 明文已清除，请重新开始流程。");
    }
    let models: string[];
    try {
      models = await this.deps.tokenne.fetchModels({
        baseUrl: UPSTREAM_BASE_URL,
        apiKey: key.plaintext,
      });
    } catch (error) {
      const mapped = asCompanionError(error, "tokenne");
      this.dispatch({ type: "MODELS_FAILED", error: mapped.toInfo() });
      throw mapped;
    }
    if (state.stage === "profile_pinned") {
      // HUB advertises the global catalog even when the key profile only allows
      // the listing models; keep the candidate list inside the pinned profile.
      const allowed = new Set(state.modelIds);
      models = models.filter((modelId) => allowed.has(modelId));
    }
    if (models.length === 0) {
      const mapped = new CompanionError(
        "tokenne",
        "validation",
        "HUB LLM Key 未返回任何模型；请先在 HUB 中确认该 Key 可用，再重试。",
      );
      this.dispatch({ type: "MODELS_FAILED", error: mapped.toInfo() });
      throw mapped;
    }
    this.dispatch({ type: "CANDIDATES_LOADED", models });
    return models;
  }

  selectModels(bindings: ModelBinding[]): void {
    this.dispatch({ type: "MODELS_SELECTED", bindings });
  }

  async createUpstream(): Promise<void> {
    this.guardWrite("创建 token-ne 上游");
    const state = this.deps.store.getState();
    if (!state || state.stage !== "models_selected") {
      throw new CompanionError("flow", "validation", "请先选择模型绑定。");
    }
    await this.publishUpstream(state, {
      name: upstreamName(state.listing?.name ?? state.key.name),
      base_url: UPSTREAM_BASE_URL,
      enabled: true,
      models: state.bindings,
    });
  }

  /** Create after the owner edits the same fields on the token-ne upstream page. */
  async createUpstreamFromDraft(draft: UpstreamHandoffDraft): Promise<void> {
    this.guardWrite("创建 token-ne 上游");
    const state = this.deps.store.getState();
    if (
      !state ||
      (state.stage !== "profile_pinned" &&
        state.stage !== "key_imported" &&
        state.stage !== "models_selected")
    ) {
      throw new CompanionError("flow", "validation", "当前流程不在可创建上游的步骤。");
    }
    const name = draft.name.trim();
    if (!name) throw new CompanionError("flow", "validation", "上游名称不能为空。");
    if (draft.models.length === 0) {
      throw new CompanionError("flow", "validation", "至少选择一个模型绑定。");
    }
    await this.publishUpstream(state, { ...draft, name }, true);
  }

  private async publishUpstream(
    state: Extract<FlowState, { stage: "models_selected" | "profile_pinned" | "key_imported" }>,
    draft: UpstreamHandoffDraft,
    keepFlowOnError = false,
  ): Promise<void> {
    const { key, listing, projectId } = state;
    const profileModelIds =
      "modelIds" in state ? state.modelIds : draft.models.map((binding) => binding.upstreamModelId);
    if (!key.plaintext) {
      throw new CompanionError("flow", "validation", "HUB LLM Key 明文已清除，请重新开始流程。");
    }
    const name = draft.name;
    let plaintext: string | null = key.plaintext;
    try {
      const existing = await this.deps.tokenne.listUpstreams();
      const linked = existing.find(
        (upstream) =>
          upstream.source?.type === "hub_companion" && upstream.source.hub_key_id === key.id,
      );
      if (linked) {
        // Association is by HUB Key ID, never by name. A renamed draft must not
        // create a second upstream for the same key (the server enforces this).
        if (state.stage === "models_selected") {
          this.dispatch({
            type: "UPSTREAM_CREATED",
            upstreamId: linked.id,
            upstreamName: linked.name,
            adopted: true,
          });
        } else {
          this.dispatch({
            type: "HANDOFF_UPSTREAM_CREATED",
            upstreamId: linked.id,
            upstreamName: linked.name,
            adopted: true,
            bindings: draft.models,
          });
        }
        return;
      }
      // A duplicate name takes the next `_<n>`; an archived upstream keeps its name
      // reserved while staying invisible to the live list, so the only way to find
      // a free name is to retry the create.
      const taken = existing.map((upstream) => upstream.name);
      let created: TokenNeUpstream | null = null;
      for (let attempt = 0; created === null; attempt += 1) {
        const candidate = sequencedName(name, taken);
        try {
          created = await this.deps.tokenne.createUpstream({
            name: candidate,
            base_url: draft.base_url,
            enabled: draft.enabled,
            tier: draft.tier,
            api_key: plaintext,
            models: draft.models.map((binding) => ({
              upstream_model_id: binding.upstreamModelId,
              model_id: binding.modelId,
              tier: binding.tier ?? null,
            })),
            wire_protocol: draft.wire_protocol,
            request_compression_algorithm: draft.request_compression_algorithm,
            egress_proxy_ids: draft.egress_proxy_ids,
            egress_selection: draft.egress_selection,
            connect_timeout_ms: draft.connect_timeout_ms,
            first_byte_timeout_ms: draft.first_byte_timeout_ms,
            idle_timeout_ms: draft.idle_timeout_ms,
            image_max_attempts: draft.image_max_attempts,
            source: {
              type: "hub_companion",
              hub_key_id: key.id,
              hub_key_name: key.name,
              hub_project_id: projectId,
              hub_listing_id: listing?.id ?? null,
              hub_channel_ids: channelIdsFor(listing),
              hub_model_ids: key.imported
                ? draft.models.map((binding) => binding.upstreamModelId)
                : profileModelIds,
              imported: key.imported,
            },
          });
        } catch (error) {
          const mapped = asCompanionError(error, "tokenne");
          if (attempt >= 5 || !isUpstreamNameConflict(mapped)) throw mapped;
          taken.push(candidate);
        }
      }
      if (state.stage === "models_selected") {
        this.dispatch({
          type: "UPSTREAM_CREATED",
          upstreamId: created.id,
          upstreamName: created.name,
          adopted: false,
        });
      } else {
        this.dispatch({
          type: "HANDOFF_UPSTREAM_CREATED",
          upstreamId: created.id,
          upstreamName: created.name,
          adopted: false,
          bindings: draft.models,
        });
      }
    } catch (error) {
      const mapped = asCompanionError(error, "tokenne");
      if (
        !keepFlowOnError &&
        (this.deps.store.getState()?.stage === "models_selected" ||
          this.deps.store.getState()?.stage === "profile_pinned" ||
          this.deps.store.getState()?.stage === "key_imported")
      ) {
        this.dispatch({ type: "UPSTREAM_FAILED", error: mapped.toInfo() });
      }
      throw mapped;
    } finally {
      plaintext = null;
    }
  }

  async retryCreate(): Promise<void> {
    this.dispatch({ type: "RETRY_CREATE" });
  }

  async retryModels(): Promise<void> {
    this.dispatch({ type: "RETRY_MODELS" });
    await this.discoverModels();
  }

  async retryUpstream(): Promise<void> {
    this.dispatch({ type: "RETRY_UPSTREAM" });
    await this.createUpstream();
  }

  async abandon(): Promise<void> {
    this.pendingKeyName = null;
    const state = this.deps.store.getState();
    const key = currentKey(state);
    if (!key) {
      this.dispatch({ type: "RESET" });
      return;
    }
    if (key.imported) {
      this.dispatch({ type: "RESET" });
      return;
    }
    await this.archiveWithOutcome(
      key.id,
      key.name,
      "已放弃流程，归档脚本创建的 HUB LLM Key。",
    );
  }

  async retryArchive(): Promise<void> {
    const state = this.deps.store.getState();
    if (state?.stage === "needs_cleanup") {
      if (!state.keyId) {
        throw new CompanionError("flow", "validation", "当前流程没有可归档的 Key ID。");
      }
      await this.archiveWithOutcome(
        state.keyId,
        state.keyName ?? state.keyId,
        "重试归档脚本创建的 HUB LLM Key。",
      );
      return;
    }
    if (state?.stage === "failed") {
      const key = state.retained.key;
      if (!key) throw new CompanionError("flow", "validation", "当前流程没有可归档的 Key。");
      if (!state.archiveRequired || key.imported) {
        throw new CompanionError("flow", "validation", "当前流程没有待归档的脚本创建 Key。");
      }
      await this.archiveWithOutcome(key.id, key.name, "重试归档脚本创建的 HUB LLM Key。");
      return;
    }
    throw new CompanionError("flow", "validation", "当前没有待归档的 Key。");
  }

  private async archiveWithOutcome(keyId: string, keyName: string, reason: string): Promise<void> {
    this.pendingKeyName = null;
    try {
      await this.deps.hub.archiveKeys([keyId]);
      this.dispatch({ type: "ARCHIVED", keyId, keyName, reason });
    } catch (error) {
      const mapped = asCompanionError(error, "hub");
      this.dispatch({
        type: "NEEDS_CLEANUP",
        keyId,
        keyName,
        reason: `${reason} 但归档失败：${mapped.message}。请在 HUB 中人工归档该 Key。`,
      });
    }
  }

  /** Archive after the flow state has already moved away; report failures without dispatching. */
  private async archiveDetached(keyId: string, keyName: string, reason: string): Promise<void> {
    this.pendingKeyName = null;
    try {
      await this.deps.hub.archiveKeys([keyId]);
    } catch (error) {
      const mapped = asCompanionError(error, "hub");
      throw new CompanionError(
        "hub",
        "server",
        `${reason} 但归档失败：${mapped.message}。请在 HUB 中人工归档 Key ${keyName}（${keyId}）。`,
      );
    }
  }
}
