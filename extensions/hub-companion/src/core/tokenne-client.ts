/**
 * token-ne management client. Calls only the documented Bearer endpoints with a
 * scoped System API Key loaded from GM storage per request. The HUB LLM Key is a
 * JSON body field only; it never appears in a URL, header or diagnostic entry.
 */
import { z } from "zod";
import { CompanionError } from "./errors";
import type { DiagnosticsSink, HttpRequest, HttpResponse, HttpTransport } from "./ports";
import {
  modelsFetchSchema,
  upstreamListSchema,
  upstreamSchema,
  type EgressSelection,
  type TokenNeUpstream,
  type UpstreamTier,
} from "./schemas";
import { HUB_ORIGIN, normalizeOrigin } from "../userscript/metadata";

const LIST_TIMEOUT_MS = 20_000;
const FETCH_TIMEOUT_MS = 30_000;
const WRITE_TIMEOUT_MS = 30_000;

export interface TokenNeClientDeps {
  transport: HttpTransport;
  /** Build-time origin pinned by the userscript's @connect permission. */
  origin: () => string;
  systemApiKey: () => string | null;
  delay?: (ms: number) => Promise<void>;
  diagnostics?: DiagnosticsSink;
}

export interface UpstreamSourceInput {
  type: "hub_companion";
  hub_key_id: string;
  hub_key_name: string;
  hub_project_id: string | null;
  hub_listing_id: string | null;
  hub_channel_ids: string[];
  hub_model_ids: string[];
  imported: boolean;
}

export interface CreateUpstreamInput {
  name: string;
  api_key: string;
  models: Array<{ upstream_model_id: string; model_id: string; tier: UpstreamTier | null }>;
  source: UpstreamSourceInput;
  base_url?: string;
  enabled?: boolean;
  tier?: UpstreamTier;
  wire_protocol?: "openai_chat_completions" | "openai_responses" | null;
  request_compression_algorithm?: "follow" | "identity" | "gzip" | "deflate" | "zstd" | null;
  egress_proxy_ids?: string[];
  egress_selection?: EgressSelection;
  connect_timeout_ms?: number;
  first_byte_timeout_ms?: number;
  idle_timeout_ms?: number;
  image_max_attempts?: number;
}

const errorBodySchema = z.object({
  error: z
    .union([
      z.object({
        code: z.string().nullish(),
        message: z.string().nullish(),
        details: z
          .array(z.object({ path: z.string().nullish(), reason: z.string().nullish() }))
          .nullish(),
      }),
      z.string(),
    ])
    .nullish(),
  message: z.string().nullish(),
});

function tokenNeErrorBody(
  text: string,
): { message: string; code: string | null; details: Array<{ path: string | null; reason: string | null }> } | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  const parsed = errorBodySchema.safeParse(raw);
  if (!parsed.success) return null;
  const { error, message } = parsed.data;
  if (typeof error === "string") return { message: error, code: null, details: [] };
  if (error) {
    return {
      message: error.message ?? "未提供错误信息",
      code: error.code ?? null,
      details: (error.details ?? []).map((item) => ({
        path: item.path ?? null,
        reason: item.reason ?? null,
      })),
    };
  }
  return message ? { message, code: null, details: [] } : null;
}

export class TokenNeClient {
  private readonly delay: (ms: number) => Promise<void>;

  constructor(private readonly deps: TokenNeClientDeps) {
    this.delay = deps.delay ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  private base(): string {
    const origin = normalizeOrigin(this.deps.origin());
    if (!origin) {
      throw new CompanionError(
        "tokenne",
        "config",
        "构建时 token-ne origin 无效；请从目标 token-ne 实例重新安装 HUB Companion。",
      );
    }
    return origin;
  }

  private authHeaders(): Record<string, string> {
    const key = this.deps.systemApiKey()?.trim();
    if (!key) {
      throw new CompanionError(
        "tokenne",
        "config",
        "未配置 System API Key，请在 Settings 中粘贴在 token-ne 系统模块创建的 Key。",
      );
    }
    return { Authorization: `Bearer ${key}`, Accept: "application/json" };
  }

  private async send(request: HttpRequest): Promise<HttpResponse> {
    try {
      return await this.deps.transport(request);
    } catch (error) {
      const timeout =
        error instanceof Error &&
        (error.name === "AbortError" || error.name === "TimeoutError" || /timed? ?out/i.test(error.message));
      throw new CompanionError(
        "tokenne",
        timeout ? "timeout" : "network",
        `无法访问 token-ne（${this.base()}）：${error instanceof Error ? error.message : String(error)}。请确认构建 origin、GM_xmlhttpRequest @connect 与网络。`,
      );
    }
  }

  private mapFailure(status: number, text: string, action: string): CompanionError {
    const body = tokenNeErrorBody(text);
    const detail = body?.message
      ? `：${body.message}${
          body.details.length > 0
            ? `（${body.details
                .map((item) => `${item.path ?? "detail"}: ${item.reason ?? "unknown"}`)
                .join("；")}）`
            : ""
        }`
      : "";
    if (status === 401) {
      return new CompanionError(
        "tokenne",
        "auth",
        `System API Key 无效或已撤销（HTTP 401）${detail}`,
        { status },
      );
    }
    if (status === 403) {
      return new CompanionError(
        "tokenne",
        "forbidden",
        `System API Key 缺少所需 scope（HTTP 403）${detail}`,
        { status },
      );
    }
    if (status === 409) {
      if (body?.code === "core_feature_unavailable") {
        return new CompanionError(
          "tokenne",
          "validation",
          `wire_protocol 被拒绝（HTTP 409）${detail}`,
          {
            status,
            recovery:
              "所选 wire_protocol 需要所有服务中 core 声明 protocol_conversion；请改选“沿用下游端点协议”，或在 core 全部升级后重试。",
          },
        );
      }
      return new CompanionError("tokenne", "conflict", `${action}冲突（HTTP 409）${detail}`, { status });
    }
    if (status === 400 || status === 415 || status === 422) {
      // The name-taken code is kept in the message so the flow can retry with the
      // next sequence; every other 422 must not be retried.
      const nameTaken = body?.code === "upstream_name_taken" ? "，upstream_name_taken" : "";
      return new CompanionError(
        "tokenne",
        "validation",
        `${action}被拒绝（HTTP ${status}${nameTaken}）${detail}`,
        { status },
      );
    }
    if (status === 404) {
      return new CompanionError(
        "tokenne",
        "version",
        `token-ne 未提供${action}接口（HTTP 404），请升级 token-ne。`,
        { status },
      );
    }
    if (status === 502) {
      return new CompanionError(
        "tokenne",
        "server",
        `token-ne 无法连接 HUB 上游（HTTP 502）${detail}`,
        { status },
      );
    }
    return new CompanionError("tokenne", "server", `${action}失败（HTTP ${status}）${detail}`, { status });
  }

  async listUpstreams(): Promise<TokenNeUpstream[]> {
    const url = `${this.base()}/api/upstreams`;
    const response = await this.send({
      url,
      method: "GET",
      headers: this.authHeaders(),
      timeoutMs: LIST_TIMEOUT_MS,
    });
    if (response.status < 200 || response.status >= 300) {
      throw this.mapFailure(response.status, response.text, "列出上游");
    }
    const parsed = upstreamListSchema.safeParse(safeJson(response.text));
    if (!parsed.success) {
      throw new CompanionError(
        "tokenne",
        "schema",
        `token-ne 上游列表不符合 openapi 契约${describeIssues(parsed.error.issues)}，请核对 token-ne 版本。`,
      );
    }
    return parsed.data.data;
  }

  /** Verify a candidate System API Key before it replaces the stored credential. */
  async validateSystemKey(key: string): Promise<void> {
    const candidate = key.trim();
    if (!candidate) {
      throw new CompanionError("tokenne", "config", "System API Key 不能为空。");
    }
    const response = await this.send({
      url: `${this.base()}/api/upstreams`,
      method: "GET",
      headers: { Authorization: `Bearer ${candidate}`, Accept: "application/json" },
      timeoutMs: LIST_TIMEOUT_MS,
    });
    if (response.status < 200 || response.status >= 300) {
      throw this.mapFailure(response.status, response.text, "验证 System API Key");
    }
    const parsed = upstreamListSchema.safeParse(safeJson(response.text));
    if (!parsed.success) {
      throw new CompanionError(
        "tokenne",
        "schema",
        `token-ne 上游列表不符合 openapi 契约${describeIssues(parsed.error.issues)}，无法确认 System API Key 可用。`,
      );
    }
  }

  async fetchModels(input: { baseUrl: string; apiKey: string }): Promise<string[]> {
    const request: HttpRequest = {
      url: `${this.base()}/api/upstreams/models/fetch`,
      method: "POST",
      headers: { ...this.authHeaders(), "Content-Type": "application/json" },
      body: JSON.stringify({
        base_url: input.baseUrl,
        auth_style: "bearer",
        api_key: input.apiKey,
      }),
      timeoutMs: FETCH_TIMEOUT_MS,
    };
    let response = await this.send(request);
    if (response.status === 502 || response.status === 503) {
      await this.delay(600);
      response = await this.send(request);
    }
    if (response.status < 200 || response.status >= 300) {
      throw this.mapFailure(response.status, response.text, "发现模型");
    }
    const parsed = modelsFetchSchema.safeParse(safeJson(response.text));
    if (!parsed.success) {
      throw new CompanionError(
        "tokenne",
        "schema",
        `token-ne 模型发现响应不符合 openapi 契约（data 应为字符串数组）${describeIssues(parsed.error.issues)}。`,
      );
    }
    return parsed.data.data;
  }

  async createUpstream(input: CreateUpstreamInput): Promise<TokenNeUpstream> {
    const body: Record<string, unknown> = {
      name: input.name,
      kind: "api_key",
      base_url: input.base_url ?? HUB_ORIGIN,
      auth_style: "bearer",
      api_key: input.api_key,
      enabled: input.enabled ?? true,
      models: input.models,
      source: input.source,
    };
    if (input.tier !== undefined) body.tier = input.tier;
    if (input.wire_protocol !== undefined) body.wire_protocol = input.wire_protocol;
    if (input.request_compression_algorithm !== undefined) {
      body.request_compression_algorithm = input.request_compression_algorithm;
    }
    if (input.egress_proxy_ids !== undefined) body.egress_proxy_ids = input.egress_proxy_ids;
    if (input.egress_selection !== undefined) body.egress_selection = input.egress_selection;
    if (input.connect_timeout_ms !== undefined) body.connect_timeout_ms = input.connect_timeout_ms;
    if (input.first_byte_timeout_ms !== undefined) {
      body.first_byte_timeout_ms = input.first_byte_timeout_ms;
    }
    if (input.idle_timeout_ms !== undefined) body.idle_timeout_ms = input.idle_timeout_ms;
    if (input.image_max_attempts !== undefined) {
      body.image_max_attempts = input.image_max_attempts;
    }
    const response = await this.send({
      url: `${this.base()}/api/upstreams`,
      method: "POST",
      headers: { ...this.authHeaders(), "Content-Type": "application/json" },
      body: JSON.stringify(body),
      timeoutMs: WRITE_TIMEOUT_MS,
    });
    if (response.status < 200 || response.status >= 300) {
      throw this.mapFailure(response.status, response.text, "创建上游");
    }
    const parsed = upstreamSchema.safeParse(safeJson(response.text));
    if (!parsed.success) {
      throw new CompanionError(
        "tokenne",
        "schema",
        `token-ne 创建上游的响应不符合 openapi 契约${describeIssues(parsed.error.issues)}，无法确认上游已落库，请在 token-ne 中核对。`,
      );
    }
    this.deps.diagnostics?.add("info", `token-ne 上游已创建 id=${parsed.data.id}`);
    return parsed.data;
  }

  /** Archive an upstream (reversible through `/restore`). Idempotent server-side. */
  async archiveUpstream(upstreamId: string): Promise<void> {
    const response = await this.send({
      url: `${this.base()}/api/upstreams/${encodeURIComponent(upstreamId)}/archive`,
      method: "POST",
      headers: { ...this.authHeaders(), "Content-Type": "application/json" },
      body: JSON.stringify({ reason: "HUB Companion：HUB LLM Key 已归档" }),
      timeoutMs: WRITE_TIMEOUT_MS,
    });
    if (response.status < 200 || response.status >= 300) {
      throw this.mapFailure(response.status, response.text, "归档上游");
    }
    this.deps.diagnostics?.add("info", `token-ne 上游已归档 id=${upstreamId}`);
  }
}

type SchemaIssue = { path?: readonly PropertyKey[]; message: string };

/** Names the failing field so a contract break is not misreported as a missing envelope. */
function describeIssues(issues: readonly SchemaIssue[]): string {
  const shown = issues.slice(0, 3);
  const parts = shown.map((issue) => {
    const path = (issue.path ?? []).map((segment) => String(segment)).join(".");
    return path ? `${path}: ${issue.message}` : issue.message;
  });
  const more = issues.length > shown.length ? `；另有 ${issues.length - shown.length} 项` : "";
  return parts.length > 0 ? `（${parts.join("；")}${more}）` : "";
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
