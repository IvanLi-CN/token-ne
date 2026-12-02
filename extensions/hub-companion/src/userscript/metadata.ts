/**
 * Single source of truth for userscript identity, permissions and HUB endpoints.
 * Pure: imported by both the runtime bundle and the Vite config that renders the
 * `==UserScript==` banner, so permissions cannot drift from the shipped build.
 */

export const HUB_ORIGIN = "https://hub.linux.do";
export const HUB_TOKEN_STORAGE_KEY = "axonhub_access_token";
export const HUB_PROJECT_STORAGE_KEY = "axonhub_selected_project_id";
export const HUB_SUPPORTED_VERSION = "0.9.x";
export const UPSTREAM_BASE_URL = HUB_ORIGIN;
export const SCRIPT_NAME = "token-ne HUB Companion";
export const SCRIPT_NAMESPACE = "token-ne/hub-companion";
export const PANEL_HOST_ID = "token-ne-hub-companion";
export const KEY_NAME_PREFIX = "token-ne/";

export const MATCHES = [`${HUB_ORIGIN}/*`] as const;
export const GRANTS = ["GM_xmlhttpRequest", "GM_setValue", "GM_getValue", "GM_addElement"] as const;

export const STORAGE_KEYS = {
  tokenneOrigin: "hubCompanion.tokenneOrigin",
  systemApiKey: "hubCompanion.systemApiKey",
  diagnostics: "hubCompanion.diagnostics",
} as const;

export interface MetadataOptions {
  version: string;
  tokenneOrigin: string;
  updateUrl?: string;
  downloadUrl?: string;
}

/** Accepts a full http(s) origin; rejects paths, queries, fragments and credentials. */
export function normalizeOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username || url.password) return null;
  if (url.search || url.hash) return null;
  if (url.pathname !== "/" && url.pathname !== "") return null;
  return url.origin;
}

/** `@connect` takes a host (no scheme); this is the only place that knows it. */
export function connectHost(origin: string): string {
  const normalized = normalizeOrigin(origin);
  if (!normalized) throw new Error(`token-ne origin is not a valid http(s) origin: ${origin}`);
  return new URL(normalized).hostname;
}

export function renderMetadata(options: MetadataOptions): string {
  const origin = normalizeOrigin(options.tokenneOrigin);
  if (!origin) {
    throw new Error(
      `TOKENNE_ORIGIN must be an http(s) origin without path, got: ${options.tokenneOrigin}`,
    );
  }
  const excludes = options.updateUrl
    ? [`// @updateURL    ${options.updateUrl}`, `// @downloadURL  ${options.downloadUrl ?? options.updateUrl}`]
    : [];
  return [
    "// ==UserScript==",
    `// @name         ${SCRIPT_NAME}`,
    `// @namespace    ${SCRIPT_NAMESPACE}`,
    `// @version      ${options.version}`,
    "// @description  token-ne 的 HUB 伴生客户端：检索 HUB 市场、管理 HUB LLM Key、创建 Managed upstream",
    "// @author       token-ne",
    ...MATCHES.map((match) => `// @match        ${match}`),
    ...GRANTS.map((grant) => `// @grant        ${grant}`),
    `// @connect      ${connectHost(origin)}`,
    "// @run-at       document-idle",
    "// @noframes",
    ...excludes,
    "// ==/UserScript==",
    "",
  ].join("\n");
}
