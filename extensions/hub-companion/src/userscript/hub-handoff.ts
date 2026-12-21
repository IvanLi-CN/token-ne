/**
 * Cross-window handoff for the final upstream step. The token-ne page receives
 * the read-only prefill fields, including the HUB LLM Key for display; the page
 * only sends configuration back and the Companion writes the credential with
 * the System API Key path.
 */
import type { Companion, UpstreamHandoffDraft } from "../core/companion";
import type { ModelBinding } from "../core/flow";
import { upstreamName } from "../core/names";
import {
  egressSelectionSchema,
  upstreamTierSchema,
  type EgressSelection,
  type UpstreamTier,
} from "../core/schemas";
import { HUB_ORIGIN, normalizeOrigin } from "./metadata";

export type HandoffStatus = "idle" | "waiting" | "submitting" | "error";

export interface HandoffState {
  status: HandoffStatus;
  message: string | null;
  recovery: string | null;
}

type Rec = Record<string, unknown>;

interface HandoffDeps {
  pageWindow: Window;
  companion: Companion;
  origin: () => string;
}

function asRecord(value: unknown): Rec | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Rec) : null;
}

function asText(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asWireProtocol(value: unknown): "openai_chat_completions" | "openai_responses" | null | undefined {
  if (value === undefined || value === null || value === "") return null;
  if (value === "openai_chat_completions" || value === "openai_responses") return value;
  return undefined;
}

function asCompressionAlgorithm(
  value: unknown,
): "follow" | "identity" | "gzip" | "deflate" | "zstd" | null | undefined {
  if (value === undefined || value === null || value === "") return null;
  if (value === "follow" || value === "identity" || value === "gzip" || value === "deflate" || value === "zstd") {
    return value;
  }
  return undefined;
}

function asEgressProxyIds(record: Rec | null): string[] | null | undefined {
  if (!record) return undefined;
  if ("egress_proxy_ids" in record) {
    const value = record.egress_proxy_ids;
    if (!Array.isArray(value)) return null;
    const ids: string[] = [];
    for (const entry of value) {
      const id = asText(entry);
      if (!id) return null;
      ids.push(id);
    }
    return ids;
  }
  // Pages older than API 5.0.0 send the removed single-proxy field; keep their
  // choice as a one-member pool instead of forwarding a field the server rejects.
  if (!("egress_proxy_id" in record)) return undefined;
  const legacy = record.egress_proxy_id;
  if (legacy === null) return [];
  const id = asText(legacy);
  return id ? [id] : null;
}

function asEgressSelection(value: unknown): EgressSelection | null | undefined {
  if (value === undefined || value === null) return undefined;
  const parsed = egressSelectionSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function asTier(record: Rec | null): UpstreamTier | null | undefined {
  // Absence is a contract break, not "inherit": a pre-2.0 page only sends `enabled`.
  if (!record || !("tier" in record)) return undefined;
  if (record.tier === null) return null;
  const parsed = upstreamTierSchema.safeParse(record.tier);
  return parsed.success ? parsed.data : undefined;
}

function asUpstreamTier(record: Rec | null): UpstreamTier | undefined {
  const value = record?.tier;
  if (value === undefined || value === null) {
    // Pages older than the tier field only send `enabled`; mirror the server mapping.
    if (typeof record?.enabled === "boolean") {
      return record.enabled ? "standard" : "disabled";
    }
    return undefined;
  }
  const parsed = upstreamTierSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function asModels(value: unknown): ModelBinding[] | null {
  if (!Array.isArray(value)) return null;
  const models: ModelBinding[] = [];
  for (const entry of value) {
    const record = asRecord(entry);
    const upstreamModelId = asText(record?.upstream_model_id);
    const modelId = asText(record?.model_id);
    const tier = asTier(record);
    if (!upstreamModelId || !modelId || tier === undefined) return null;
    models.push({ upstreamModelId, modelId, tier });
  }
  // An empty list is a valid page state; the Companion reports the missing
  // binding with a user-facing message instead of treating it as malformed.
  return models;
}

function handoffId(): string {
  const value = globalThis.crypto?.randomUUID?.();
  if (value) return value;
  const bytes = new Uint8Array(12);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export class HubHandoff {
  private snapshot: HandoffState = { status: "idle", message: null, recovery: null };
  private readonly listeners = new Set<() => void>();
  private popup: Window | null = null;
  private id: string | null = null;
  private targetOrigin: string | null = null;
  private settled = false;
  private poll: ReturnType<typeof setInterval> | null = null;
  private messageHandler: ((event: MessageEvent) => void) | null = null;

  constructor(private readonly deps: HandoffDeps) {}

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly get = (): HandoffState => this.snapshot;

  private set(next: HandoffState): void {
    this.snapshot = next;
    for (const listener of this.listeners) listener();
  }

  private showProblem(message: string, recovery: string | null): void {
    this.set({ status: "error", message, recovery });
  }

  private post(type: string, payload?: unknown): void {
    if (!this.popup || !this.targetOrigin) return;
    try {
      this.popup.postMessage({ type, handoff: this.id, ...(payload === undefined ? {} : { payload }) }, this.targetOrigin);
    } catch {
      // The window can disappear between the ready message and the reply.
    }
  }

  private prefill(): unknown | null {
    const state = this.deps.companion.getState();
    if (
      !state ||
      (state.stage !== "profile_pinned" && state.stage !== "key_imported") ||
      !state.key.plaintext
    ) {
      return null;
    }
    return {
      name: upstreamName(state.listing?.name ?? state.key.name),
      base_url: HUB_ORIGIN,
      api_key: state.key.plaintext,
      capabilities: [],
      candidates: state.candidates ?? [],
    };
  }

  private submit(payload: unknown): void {
    if (this.settled || this.snapshot.status === "submitting") return;
    const state = this.deps.companion.getState();
    if (!state || (state.stage !== "profile_pinned" && state.stage !== "key_imported")) {
      this.post("hub-companion:error", { message: "HUB Companion 流程已结束，无法保存上游。" });
      return;
    }
    const record = asRecord(payload);
    const name = asText(record?.name);
    const baseUrl = asText(record?.base_url);
    const models = asModels(record?.models);
    const tier = asUpstreamTier(record);
    const wireProtocol = asWireProtocol(record?.wire_protocol);
    const compression = asCompressionAlgorithm(record?.request_compression_algorithm);
    const egressProxyIds = asEgressProxyIds(record);
    const egressSelection = asEgressSelection(record?.egress_selection);
    if (
      !name ||
      !baseUrl ||
      !models ||
      wireProtocol === undefined ||
      compression === undefined ||
      egressProxyIds === null ||
      egressSelection === null
    ) {
      this.post("hub-companion:error", { message: "token-ne 返回的上游配置不完整。" });
      return;
    }
    if (tier === undefined) {
      this.post("hub-companion:error", { message: "上游 tier 无效，请刷新创建页面后重试。" });
      return;
    }
    const draft: UpstreamHandoffDraft = {
      name,
      base_url: baseUrl,
      enabled: record?.enabled === true,
      tier,
      models,
      wire_protocol: wireProtocol,
      request_compression_algorithm: compression,
      egress_proxy_ids: egressProxyIds,
      egress_selection: egressSelection,
      connect_timeout_ms: asNumber(record?.connect_timeout_ms),
      first_byte_timeout_ms: asNumber(record?.first_byte_timeout_ms),
      idle_timeout_ms: asNumber(record?.idle_timeout_ms),
      image_max_attempts: asNumber(record?.image_max_attempts),
    };
    this.settled = true;
    this.set({ status: "submitting", message: "正在通过 token-ne 创建上游…", recovery: null });
    void this.deps.companion
      .createUpstreamFromDraft(draft)
      .then((created) => {
        const stateAfter = this.deps.companion.getState();
        const id =
          stateAfter?.stage === "upstream_created" ? stateAfter.upstreamId : "";
        const upstreamNameValue =
          stateAfter?.stage === "upstream_created" ? stateAfter.upstreamName : name;
        this.post("hub-companion:created", { id, name: upstreamNameValue });
        this.set({ status: "idle", message: null, recovery: null });
        this.cleanup();
      })
      .catch((failure: unknown) => {
        this.settled = false;
        const message = failure instanceof Error ? failure.message : String(failure);
        this.post("hub-companion:error", { message });
        this.showProblem(
          `创建上游失败：${message}`,
          "可在 token-ne 页面重试；关闭该窗口会归档当前 HUB LLM Key 并结束流程。",
        );
      });
  }

  async cancel(): Promise<void> {
    if (this.snapshot.status === "submitting") {
      throw new Error("上游创建已提交，无法取消；请等待创建结果。");
    }
    if (this.settled && this.popup) return;
    this.settled = true;
    try {
      await this.deps.companion.abandon();
    } finally {
      this.post("hub-companion:canceled");
      this.cleanup();
    }
  }

  open(): void {
    const state = this.deps.companion.getState();
    if (!state || (state.stage !== "profile_pinned" && state.stage !== "key_imported")) {
      this.showProblem("当前流程不在可选择模型的步骤，无法打开 token-ne 创建页。", "请先完成 HUB Key 创建与 profile 固定。");
      return;
    }
    if (!state.key.plaintext) {
      this.showProblem("HUB LLM Key 明文已清除，无法打开 token-ne 创建页。", "请重新开始创建流程。");
      return;
    }
    if (state.candidates === null) {
      this.showProblem("HUB LLM Key 的模型列表仍在读取中。", "等待模型发现完成后点击“打开 token-ne 创建上游”。");
      return;
    }
    if (this.popup && !this.popup.closed && this.id) {
      this.popup.focus();
      return;
    }
    const origin = normalizeOrigin(this.deps.origin());
    if (!origin) {
      this.showProblem(
        "脚本的 token-ne 构建 origin 无效。",
        "请从目标 token-ne 实例重新安装 HUB Companion。",
      );
      return;
    }
    const id = handoffId();
    // The hub-handoff page renders the form without the list and without the
    // drawer shell, so the window can close itself once the save is confirmed.
    // This literal is shipped with the web app in one release (`make hub-userscript`
    // embeds the build into the server), so it moves with web/src/app/router.tsx.
    const url = `${origin}/upstreams/hub-handoff/new?hub_handoff=${encodeURIComponent(id)}`;
    const popup = this.deps.pageWindow.open(
      url,
      "token-ne-hub-upstream",
      "popup,width=1100,height=900",
    );
    if (!popup) {
      this.showProblem(
        "浏览器阻止了 token-ne 新窗口。",
        "请允许 hub.linux.do 弹出窗口，然后点击“重新打开”。",
      );
      return;
    }
    this.cleanup();
    this.id = id;
    this.targetOrigin = origin;
    this.popup = popup;
    this.settled = false;
    this.messageHandler = (event) => this.handleMessage(event);
    this.deps.pageWindow.addEventListener("message", this.messageHandler);
    this.poll = setInterval(() => {
      if (!this.popup || this.settled) return;
      if (!this.popup.closed) return;
      if (this.snapshot.status === "submitting") return;
      const stage = this.deps.companion.getState()?.stage;
      if (stage === "profile_pinned" || stage === "key_imported") {
        void this.deps.companion.abandon();
      }
      this.set({ status: "idle", message: null, recovery: null });
      this.cleanup();
    }, 1000);
    this.set({ status: "waiting", message: "已打开 token-ne 创建上游窗口；请在那里保存。", recovery: null });
  }

  private handleMessage(event: MessageEvent): void {
    if (!this.popup || event.source !== this.popup || event.origin !== this.targetOrigin) return;
    const data = asRecord(event.data);
    if (!data || data.handoff !== this.id) return;
    const type = asText(data.type);
    if (type === "token-ne:hub-ready") {
      const payload = this.prefill();
      if (payload) this.post("hub-companion:prefill", payload);
      return;
    }
    if (type === "token-ne:hub-submit") {
      this.submit(data.payload);
      return;
    }
    if (type === "token-ne:hub-cancel") {
      if (this.settled) return;
      this.settled = true;
      this.post("hub-companion:canceled");
      const stage = this.deps.companion.getState()?.stage;
      if (stage === "profile_pinned" || stage === "key_imported") {
        void this.deps.companion.abandon().finally(() => {
          this.set({ status: "idle", message: null, recovery: null });
          this.cleanup();
        });
      } else {
        this.set({ status: "idle", message: null, recovery: null });
        this.cleanup();
      }
    }
  }

  private cleanup(): void {
    if (this.poll !== null) clearInterval(this.poll);
    this.poll = null;
    if (this.messageHandler) {
      this.deps.pageWindow.removeEventListener("message", this.messageHandler);
    }
    this.messageHandler = null;
    this.popup = null;
    this.id = null;
    this.targetOrigin = null;
  }
}
