/**
 * HUB management client. Uses the page's own session copy (read per request, kept
 * only in this closure) through an injected same-origin transport. No cookie API,
 * no persistence, no token in URLs, logs or diagnostics.
 */
import { CompanionError } from "./errors";
import {
  classifyGraphQLError,
  DOCUMENTS,
  HUB_GRAPHQL_PATH,
  parseArchiveResult,
  parseCreatedKey,
  parseKeyList,
  parsePinnedProfile,
  type KeyPage,
  parseProjects,
  parseStatusResult,
  readGraphQLErrors,
} from "./graphql";
import { normalizeMarketPayload, type MarketPage } from "./market";
import type { DiagnosticsSink, HubSession, HttpRequest, HttpResponse, HttpTransport } from "./ports";
import type { CreatedHubKey, HubKey, HubKeyProfile, HubProject } from "./schemas";
import { HUB_ORIGIN } from "../userscript/metadata";

/** Enum literal used for `updateAPIKeyStatus`; unverified against a live HUB and surfaced as-is on failure. */
export const HUB_KEY_DISABLED_STATUS = "disabled";
const MARKET_TTL_MS = 60_000;
const MARKET_TIMEOUT_MS = 15_000;
const GRAPHQL_TIMEOUT_MS = 20_000;
const KEY_PAGE_SIZE = 100;
const MAX_KEY_PAGES = 3;

export interface HubClientDeps {
  transport: HttpTransport;
  readSession: () => HubSession | null;
  readProjectId?: () => string | null;
  now?: () => number;
  delay?: (ms: number) => Promise<void>;
  diagnostics?: DiagnosticsSink;
}

interface JsonRecord {
  [key: string]: unknown;
}

function parseJsonValue(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function parseJsonRecord(text: string): JsonRecord | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as JsonRecord)
      : null;
  } catch {
    return null;
  }
}

function isAbortError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "AbortError" || error.name === "TimeoutError" || /timed? ?out/i.test(error.message))
  );
}

/**
 * `channelIDs` in `APIKeyProfileInput` is `[Int!]` while HUB hands out channels as
 * `gid://axonhub/Channel/<int>` (or a bare int in older payloads).
 */
export function localChannelId(raw: string): number | null {
  const text = raw.trim();
  if (/^\d+$/.test(text)) {
    const value = Number(text);
    return Number.isSafeInteger(value) ? value : null;
  }
  const match = /^gid:\/\/axonhub\/Channel\/(\d+)$/.exec(text);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isSafeInteger(value) ? value : null;
}

export class HubClient {
  private readonly now: () => number;
  private readonly delay: (ms: number) => Promise<void>;
  private readonly marketCache = new Map<string, { at: number; page: MarketPage }>();

  constructor(private readonly deps: HubClientDeps) {
    this.now = deps.now ?? Date.now;
    this.delay = deps.delay ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  private session(): string {
    const session = this.deps.readSession();
    if (!session || !session.token) {
      throw new CompanionError("hub", "auth", "未检测到 HUB session token，请先在 hub.linux.do 登录。");
    }
    if (session.expiresAt !== null && session.expiresAt <= this.now() + 10_000) {
      throw new CompanionError("hub", "auth", "HUB session token 已过期，请重新登录 hub.linux.do。");
    }
    return session.token;
  }

  private async send(request: HttpRequest): Promise<HttpResponse> {
    try {
      return await this.deps.transport(request);
    } catch (error) {
      if (isAbortError(error)) {
        throw new CompanionError("hub", "timeout", "HUB 请求超时。", { retryable: true });
      }
      throw new CompanionError(
        "hub",
        "network",
        `无法访问 HUB：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private authHeaders(token: string, projectId = this.deps.readProjectId?.()?.trim()): Record<string, string> {
    return {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
      ...(projectId ? { "X-Project-ID": projectId } : {}),
    };
  }

  private mapHttpError(status: number, action: string): CompanionError {
    if (status === 401) {
      return new CompanionError("hub", "auth", `HUB 拒绝了${action}（HTTP 401），请重新登录。`, {
        status,
      });
    }
    if (status === 403) {
      return new CompanionError("hub", "forbidden", `HUB 账号无权${action}（HTTP 403）。`, { status });
    }
    if (status === 404) {
      return new CompanionError(
        "hub",
        "version",
        `HUB 未提供${action}接口（HTTP 404），需要更新 HUB Companion。`,
        { status },
      );
    }
    return new CompanionError("hub", "server", `HUB ${action}失败（HTTP ${status}）。`, { status });
  }

  async health(): Promise<string> {
    const response = await this.send({
      url: `${HUB_ORIGIN}/health`,
      method: "GET",
      headers: { Accept: "application/json" },
      timeoutMs: 8_000,
      // Cloudflare rejects an uncredentialed /health request with 403. This public
      // version probe may carry the page's same-origin WAF cookie; API calls still omit.
      credentials: "same-origin",
    });
    if (response.status < 200 || response.status >= 300) {
      throw this.mapHttpError(response.status, "读取 HUB 版本");
    }
    const payload = parseJsonRecord(response.text);
    const nestedData = payload?.data;
    const dataVersion =
      typeof nestedData === "object" && nestedData !== null && "version" in nestedData
        ? nestedData.version
        : undefined;
    const candidate = payload?.version ?? dataVersion;
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return candidate.trim();
    }
    // The observed deployment also exposes the version as a plain-text body.
    const plain = response.text.trim();
    if (/^v?\d+\.\d+(?:\.\d+)?$/.test(plain)) return plain;
    throw new CompanionError("hub", "schema", "HUB /health 未返回版本，无法确认兼容性。");
  }

  async market(
    query: { search: string; page: number },
    options: { force?: boolean } = {},
  ): Promise<MarketPage> {
    const projectId = this.deps.readProjectId?.()?.trim() ?? "";
    const cacheKey = `${projectId}\u0000${query.search}\u0000${query.page}`;
    const cached = this.marketCache.get(cacheKey);
    if (!options.force && cached && this.now() - cached.at < MARKET_TTL_MS) {
      return cached.page;
    }
    const token = this.session();
    const params = new URLSearchParams({ search: query.search.trim(), page: String(query.page) });
    const url = `${HUB_ORIGIN}/admin/marketplace/channels?${params.toString()}`;
    let lastError: CompanionError | null = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const response = await this.send({
          url,
          method: "GET",
          headers: this.authHeaders(token, projectId),
          timeoutMs: MARKET_TIMEOUT_MS,
        });
        if (response.status === 429 || response.status >= 500) {
          lastError = this.mapHttpError(response.status, "检索市场");
          if (attempt === 0) {
            await this.delay(400);
            continue;
          }
          throw lastError;
        }
        if (response.status < 200 || response.status >= 300) {
          throw this.mapHttpError(response.status, "检索市场");
        }
        const payload = parseJsonValue(response.text);
        if (payload === undefined) {
          throw new CompanionError("hub", "schema", "HUB 市场响应不是 JSON，需要更新 HUB Companion。");
        }
        const page = normalizeMarketPayload(payload, query.page);
        this.marketCache.set(cacheKey, { at: this.now(), page });
        this.deps.diagnostics?.add("info", `HUB 市场 page=${page.page} listings=${page.listings.length}`);
        return page;
      } catch (error) {
        const mapped = error instanceof CompanionError ? error : new CompanionError("hub", "network", String(error));
        if (!mapped.retryable || attempt === 1) throw mapped;
        lastError = mapped;
        await this.delay(400);
      }
    }
    throw lastError ?? new CompanionError("hub", "network", "HUB 市场请求失败。");
  }

  private async graphql<T>(
    query: string,
    variables: Record<string, unknown>,
    parse: (data: unknown) => T,
  ): Promise<T> {
    const token = this.session();
    const response = await this.send({
      url: `${HUB_ORIGIN}${HUB_GRAPHQL_PATH}`,
      method: "POST",
      headers: { ...this.authHeaders(token), "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
      timeoutMs: GRAPHQL_TIMEOUT_MS,
    });
    if (response.status < 200 || response.status >= 300) {
      throw this.mapHttpError(response.status, "管理 API 调用");
    }
    const payload = parseJsonRecord(response.text);
    if (!payload) {
      throw new CompanionError("hub", "schema", "HUB GraphQL 响应不是 JSON 对象，需要更新 HUB Companion。");
    }
    const messages = readGraphQLErrors(payload);
    if (messages.length > 0) {
      throw classifyGraphQLError(messages, response.status);
    }
    if (payload.data === undefined || payload.data === null) {
      throw new CompanionError("hub", "schema", "HUB GraphQL 响应缺少 data，需要更新 HUB Companion。");
    }
    return parse(payload.data);
  }

  async listProjects(): Promise<HubProject[]> {
    return this.graphql(DOCUMENTS.listProjects, { first: 50 }, parseProjects);
  }

  async listKeys(): Promise<HubKey[]> {
    const keys: HubKey[] = [];
    let after: string | null = null;
    for (let page = 0; page < MAX_KEY_PAGES; page += 1) {
      const result: KeyPage = await this.graphql(
        DOCUMENTS.listKeys,
        { first: KEY_PAGE_SIZE, after },
        parseKeyList,
      );
      keys.push(...result.keys);
      if (!result.hasNextPage || !result.endCursor) return keys;
      after = result.endCursor;
    }
    this.deps.diagnostics?.add("warn", `HUB Key 列表超过 ${MAX_KEY_PAGES * KEY_PAGE_SIZE} 条，仅显示前部分。`);
    return keys;
  }

  async createKey(input: { name: string; projectId: string }): Promise<CreatedHubKey> {
    return this.graphql(
      DOCUMENTS.createKey,
      { input: { name: input.name, projectID: input.projectId } },
      parseCreatedKey,
    );
  }

  async pinProfile(input: {
    keyId: string;
    profileName: string;
    modelIds: string[];
    channelIds?: string[];
  }): Promise<HubKeyProfile> {
    const profile: Record<string, unknown> = {
      name: input.profileName,
      modelIDs: input.modelIds,
    };
    // HUB exposes channels as global IDs (`gid://axonhub/Channel/25999`) but
    // `APIKeyProfileInput.channelIDs` is `[Int!]`, the local numeric ID. A
    // channel we cannot localize must fail closed: pinning only the models
    // would silently widen the Key to every channel of the listing.
    const channelIDs = (input.channelIds ?? []).map((id) => {
      const local = localChannelId(id);
      if (local === null) {
        throw new CompanionError(
          "hub",
          "schema",
          `HUB channel ID 无法解析为数字渠道（${id}），未把 Key 固定到该渠道。`,
        );
      }
      return local;
    });
    const uniqueChannelIDs = [...new Set(channelIDs)];
    if (uniqueChannelIDs.length > 0) {
      profile.channelIDs = uniqueChannelIDs;
      // `manual` is the only binding mode where channelIDs constrain routing;
      // under `dynamic` HUB may route the Key outside the pinned channel.
      profile.channelBindingMode = "manual";
    }
    return this.graphql(
      DOCUMENTS.pinProfile,
      {
        id: input.keyId,
        input: { activeProfile: input.profileName, profiles: [profile] },
      },
      (data) =>
        parsePinnedProfile(data, {
          profileName: input.profileName,
          modelIds: input.modelIds,
          channelIds: uniqueChannelIDs,
        }),
    );
  }

  async updateStatus(keyId: string, status: string): Promise<{ id: string; status: string | null }> {
    return this.graphql(DOCUMENTS.updateStatus, { id: keyId, status }, parseStatusResult);
  }

  async archiveKeys(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    await this.graphql(DOCUMENTS.archiveKeys, { ids }, (data) => parseArchiveResult(data, ids));
  }
}
