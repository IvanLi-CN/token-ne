/**
 * Browser ports for the userscript sandbox: GM_xmlhttpRequest for token-ne,
 * page-context fetch for HUB, GM key/value for non-HUB settings, and the page's
 * localStorage for the HUB session (read into memory, never persisted).
 */
import {
  HUB_PROJECT_STORAGE_KEY,
  HUB_TOKEN_STORAGE_KEY,
  normalizeOrigin,
  PANEL_HOST_ID,
  STORAGE_KEYS,
} from "./metadata";
import type {
  DiagnosticsEntry,
  DiagnosticsSink,
  HubSession,
  HttpRequest,
  HttpResponse,
  HttpTransport,
  KeyValueStore,
} from "../core/ports";
import { sanitizeMessage } from "../core/errors";

interface GMResponse {
  status: number;
  responseHeaders?: string;
  responseText?: string;
}

interface GMRequestDetails {
  method: string;
  url: string;
  headers?: Record<string, string>;
  data?: string;
  timeout?: number;
  anonymous?: boolean;
  responseType?: "text";
  onload: (response: GMResponse) => void;
  onerror: (error: unknown) => void;
  ontimeout: () => void;
  onabort: () => void;
}

declare function GM_xmlhttpRequest(details: GMRequestDetails): unknown;
declare function GM_getValue<T>(key: string, fallback?: T): T;
declare function GM_setValue(key: string, value: unknown): void;
declare function GM_addElement(
  parent: Node,
  tagName: string,
  attributes: Record<string, string>,
): HTMLElement | undefined;

function abortError(message: string): Error {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

function withResolvers<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** token-ne only: cross-origin request with an explicit Authorization header. */
export const gmTransport: HttpTransport = (request: HttpRequest) => {
  if (typeof GM_xmlhttpRequest !== "function") {
    return Promise.reject(new Error("当前脚本管理器未提供 GM_xmlhttpRequest，无法访问 token-ne。"));
  }
  const { promise, resolve, reject } = withResolvers<HttpResponse>();
  try {
    GM_xmlhttpRequest({
      method: request.method,
      url: request.url,
      headers: request.headers,
      data: request.body,
      timeout: request.timeoutMs,
      anonymous: true,
      responseType: "text",
      onload: (response) => {
        resolve({
          status: response.status,
          headers: parseHeaders(response.responseHeaders ?? ""),
          text: response.responseText ?? "",
        });
      },
      onerror: () => reject(new Error("GM_xmlhttpRequest 网络错误")),
      ontimeout: () => reject(abortError("GM_xmlhttpRequest 超时")),
      onabort: () => reject(abortError("GM_xmlhttpRequest 被取消")),
    });
  } catch (error) {
    reject(error instanceof Error ? error : new Error(String(error)));
  }
  return promise;
};

function parseHeaders(raw: string): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const index = line.indexOf(":");
    if (index <= 0) continue;
    headers[line.slice(0, index).trim().toLowerCase()] = line.slice(index + 1).trim();
  }
  return headers;
}

/** HUB same-origin calls through the page's fetch; session cookies are not used. */
export function createHubTransport(pageFetch: typeof fetch): HttpTransport {
  return async (request: HttpRequest): Promise<HttpResponse> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), request.timeoutMs);
    try {
      const response = await pageFetch(request.url, {
        method: request.method,
        headers: request.headers,
        body: request.body,
        credentials: request.credentials ?? "omit",
        redirect: "follow",
        signal: controller.signal,
      });
      const text = await response.text();
      const headers: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
      return { status: response.status, headers, text };
    } finally {
      clearTimeout(timer);
    }
  };
}

/** GM storage is only used for the System API Key and non-secret settings. */
export const gmStore: KeyValueStore = {
  get(key) {
    if (typeof GM_getValue !== "function") return null;
    const value = GM_getValue<unknown>(key, null);
    return typeof value === "string" && value.length > 0 ? value : null;
  },
  set(key, value) {
    if (typeof GM_setValue !== "function") {
      throw new Error("当前脚本管理器未提供 GM_setValue，无法保存设置。");
    }
    GM_setValue(key, value);
  },
  remove(key) {
    if (typeof GM_setValue !== "function") {
      throw new Error("当前脚本管理器未提供 GM_setValue，无法清除设置。");
    }
    GM_setValue(key, "");
  },
};

export interface HubSessionState {
  status: "missing" | "valid" | "expired" | "unknown";
  expiresAt: number | null;
}

function readRawHubToken(pageWindow: Window): string | null {
  try {
    const token = pageWindow.localStorage.getItem(HUB_TOKEN_STORAGE_KEY);
    return token && token.trim().length > 0 ? token.trim() : null;
  } catch {
    return null;
  }
}

export function readHubSession(pageWindow: Window, now = Date.now()): HubSession | null {
  const token = readRawHubToken(pageWindow);
  if (!token) return null;
  const expiresAt = jwtExpiry(token);
  if (expiresAt !== null && expiresAt <= now) return null;
  return { token, expiresAt };
}

/** Settings/diagnostics view of the HUB login, distinguishing missing from expired. */
export function readHubProjectId(pageWindow: Window): string | null {
  try {
    const value = pageWindow.localStorage.getItem(HUB_PROJECT_STORAGE_KEY)?.trim();
    return value ? value : null;
  } catch {
    return null;
  }
}

export function hubSessionState(pageWindow: Window, now = Date.now()): HubSessionState {
  const token = readRawHubToken(pageWindow);
  if (!token) return { status: "missing", expiresAt: null };
  const expiresAt = jwtExpiry(token);
  if (expiresAt === null) return { status: "unknown", expiresAt: null };
  return { status: expiresAt <= now ? "expired" : "valid", expiresAt };
}

function jwtExpiry(token: string): number | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(base64UrlDecode(parts[1] ?? "")) as unknown;
    if (typeof payload !== "object" || payload === null || !("exp" in payload)) return null;
    const exp = (payload as { exp: unknown }).exp;
    return typeof exp === "number" && Number.isFinite(exp) ? exp * 1000 : null;
  } catch {
    return null;
  }
}

function base64UrlDecode(value: string): string {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(value.length / 4) * 4, "=");
  return atob(padded);
}

export class MemoryDiagnostics implements DiagnosticsSink {
  private entries: DiagnosticsEntry[] = [];
  private readonly listeners = new Set<() => void>();

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getEntries = (): DiagnosticsEntry[] => this.entries;

  add(level: DiagnosticsEntry["level"], message: string): void {
    this.entries = [...this.entries.slice(-99), { at: Date.now(), level, message: sanitizeMessage(message) }];
    for (const listener of this.listeners) listener();
  }

  clear(): void {
    this.entries = [];
    for (const listener of this.listeners) listener();
  }
}

export class SettingsStore {
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly store: KeyValueStore,
    readonly buildOrigin: string,
  ) {}

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getOrigin = (): string => {
    const stored = this.store.get(STORAGE_KEYS.tokenneOrigin);
    return (stored ? normalizeOrigin(stored) : null) ?? this.buildOrigin;
  };

  readonly getSystemApiKey = (): string | null => this.store.get(STORAGE_KEYS.systemApiKey);

  readonly diagnosticsEnabled = (): boolean => this.store.get(STORAGE_KEYS.diagnostics) === "1";

  setOrigin(raw: string): string {
    const origin = normalizeOrigin(raw);
    if (!origin) {
      throw new Error("origin 必须是 http(s) origin，且不能包含路径、查询串或片段。");
    }
    this.store.set(STORAGE_KEYS.tokenneOrigin, origin);
    this.notify();
    return origin;
  }

  setSystemApiKey(value: string | null): void {
    if (value && value.trim()) {
      this.store.set(STORAGE_KEYS.systemApiKey, value.trim());
    } else {
      this.store.remove(STORAGE_KEYS.systemApiKey);
    }
    this.notify();
  }

  setDiagnosticsEnabled(enabled: boolean): void {
    this.store.set(STORAGE_KEYS.diagnostics, enabled ? "1" : "0");
    this.notify();
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }
}

export function addPanelHost(): HTMLElement {
  const existing = document.getElementById(PANEL_HOST_ID);
  if (existing) return existing;
  try {
    if (typeof GM_addElement === "function") {
      const created = GM_addElement(document.body, "div", { id: PANEL_HOST_ID });
      if (created) return created;
    }
  } catch {
    // Fall through to a plain host node; CSP or sandbox quirks must not break the panel.
  }
  const host = document.createElement("div");
  host.id = PANEL_HOST_ID;
  document.body.appendChild(host);
  return host;
}

export function secureSuffix(): string {
  const bytes = new Uint8Array(3);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
