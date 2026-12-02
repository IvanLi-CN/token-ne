/** Injected browser capabilities. Core modules never touch GM_*, DOM or fetch directly. */

export type HttpMethod = "GET" | "POST";

export interface HttpRequest {
  url: string;
  method: HttpMethod;
  headers: Record<string, string>;
  body?: string;
  timeoutMs: number;
  /** Browser fetch behavior; HUB API calls omit cookies, health may need same-origin. */
  credentials?: "omit" | "same-origin" | "include";
}

export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  text: string;
}

export type HttpTransport = (request: HttpRequest) => Promise<HttpResponse>;

/** Persistent key/value slot for non-HUB credentials (System API Key, settings). */
export interface KeyValueStore {
  get(key: string): string | null;
  set(key: string, value: string): void;
  remove(key: string): void;
}

export interface HubSession {
  token: string;
  /** Epoch milliseconds from the JWT `exp` claim; null when the token has no readable expiry. */
  expiresAt: number | null;
}

export interface DiagnosticsEntry {
  at: number;
  level: "info" | "warn" | "error";
  message: string;
}

export interface DiagnosticsSink {
  add(level: DiagnosticsEntry["level"], message: string): void;
}

export interface FlowErrorInfo {
  source: "hub" | "tokenne" | "flow" | "config";
  kind: string;
  message: string;
  status: number | null;
  retryable: boolean;
}
