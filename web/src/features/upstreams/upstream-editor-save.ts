import { ApiError } from "../../lib/api";
import { requestCompressionAlgorithmOf } from "../../lib/compression";
import { modelsApi } from "../models/api";
import {
  type Capability,
  type EgressSelection,
  type UpstreamCompatibility,
  type UpstreamTier,
  type UpstreamUpdate,
  upstreamsApi,
  type WireProtocol,
} from "./api";
import { timeouts } from "./upstream-editor-fields";

/** Every upstream model needs its system model; the first gap is named. */
export function incompleteRow(capabilities: Capability[]): string | undefined {
  const broken = capabilities.find((row) => !row.model_id);
  return broken
    ? `「${broken.upstream_model_id}」还没有选系统模型，请先在上面的绑定里补上。`
    : undefined;
}

/**
 * The store reports binding failures as `models[i].field`; the editor page
 * places them on the affected row so the owner can fix it.
 */
export function rowErrorsFrom(failure: unknown): Map<number, { short: string; detail: string }> {
  const located = new Map<number, { short: string; detail: string }>();
  if (!(failure instanceof ApiError)) return located;
  for (const item of failure.details) {
    const match = /^models\[(\d+)\]\.(model_id|upstream_model_id|tier)$/.exec(item.path);
    if (!match) continue;
    const index = Number(match[1]);
    const field =
      match[2] === "model_id"
        ? "系统模型 ID"
        : match[2] === "upstream_model_id"
          ? "上游模型 ID"
          : "档位";
    const reason = /unique/i.test(item.reason) ? "重复" : item.reason;
    located.set(index, { short: `${field} ${reason}`, detail: `${item.path}：${item.reason}` });
  }
  return located;
}

/** System models typed into the form that the preset list does not hold yet. */
export function newSystemModels(
  capabilities: Capability[],
  known: { model_id: string }[] | undefined,
): string[] {
  const preset = new Set(known?.map((model) => model.model_id));
  return [
    ...new Set(
      capabilities
        .map((row) => row.model_id)
        .filter((modelId) => modelId !== "" && !preset.has(modelId)),
    ),
  ];
}

/**
 * A typed system model that is still unknown by the time the request goes out
 * becomes a new, switched-off preset. A concurrent or earlier attempt already
 * creating it is present, not a failure.
 */
export async function createMissingSystemModels(
  modelIds: string[],
): Promise<{ created: string[]; failure?: unknown }> {
  const created: string[] = [];
  for (const modelId of modelIds) {
    try {
      await modelsApi.create({
        model_id: modelId,
        enabled: false,
        shutdown_date: null,
        billing: {
          input_usd_per_mtok: null,
          cached_input_usd_per_mtok: null,
          output_usd_per_mtok: null,
        },
      });
      created.push(modelId);
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 409) continue;
      return { created, failure };
    }
  }
  return { created };
}

export function buildUpstreamBody(
  data: FormData,
  {
    capabilities,
    wireProtocol,
    tier,
    egressProxyIds,
    egressSelection,
    compressionAlgorithm,
    revision,
    providerPreset = "",
    compatibility = null,
  }: {
    capabilities: Capability[];
    wireProtocol: WireProtocol | "";
    tier: UpstreamTier;
    egressProxyIds: string[];
    egressSelection: EgressSelection;
    compressionAlgorithm: string;
    revision: number | undefined;
    providerPreset?: string;
    compatibility?: UpstreamCompatibility | null;
  },
): UpstreamUpdate {
  return {
    name: String(data.get("name")),
    kind: "api_key",
    base_url: String(data.get("base_url")),
    auth_style: data.get("auth_style") === "api_key" ? "api_key" : "bearer",
    wire_protocol: wireProtocol || null,
    provider_preset: providerPreset || null,
    ...(compatibility ? { compatibility } : {}),
    // `enabled` stays the management/catalog flag; blocked keeps syncing.
    enabled: tier !== "disabled",
    tier,
    egress_proxy_ids: egressProxyIds,
    egress_selection: egressSelection,
    request_compression_algorithm: requestCompressionAlgorithmOf(compressionAlgorithm),
    models: capabilities,
    capabilities_revision: revision,
    // The update API always requires the field; an empty input means the default 1.
    image_max_attempts: Number(data.get("image_max_attempts")) || 1,
    ...Object.fromEntries(
      timeouts.filter(([key]) => data.get(key) !== "").map(([key]) => [key, Number(data.get(key))]),
    ),
  };
}

/**
 * 兼容覆盖在提交前按 JSON 对象校验；空文本表示没有覆盖。服务端仍会做完整
 * 字段校验，这里只把最直接的输入错误留在字段旁。
 */
export function parseCompatibility(
  text: string,
):
  | { value: UpstreamCompatibility | null; error?: undefined }
  | { value?: undefined; error: string } {
  const trimmed = text.trim();
  if (trimmed === "") return { value: null };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { error: "兼容覆盖不是合法 JSON，请修正后再保存。" };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
    return { error: '兼容覆盖必须是 JSON 对象，例如 {"request_headers":{}}。' };
  return { value: parsed as UpstreamCompatibility };
}

/** Reload the server's current capabilities and describe the diff for the owner. */
export async function fetchLatestCapabilities(upstreamId: string, current: Capability[]) {
  const latest = await upstreamsApi.get(upstreamId);
  const key = (row: Capability) => `${row.upstream_model_id}\u0000${row.model_id}`;
  const label = (row: Capability) => `${row.upstream_model_id} / ${row.model_id}`;
  const previous = new Map(current.map((row) => [key(row), row]));
  const next = new Map(latest.models.map((row) => [key(row), row]));
  const added = [...next]
    .filter(([binding]) => !previous.has(binding))
    .map(([, row]) => label(row));
  const removed = [...previous]
    .filter(([binding]) => !next.has(binding))
    .map(([, row]) => label(row));
  return {
    models: latest.models,
    revision: latest.capabilities_revision,
    note: `已重新加载最新能力：新增 ${added.join("、") || "无"}；移除 ${removed.join("、") || "无"}。请检查差异后重新保存。`,
  };
}
