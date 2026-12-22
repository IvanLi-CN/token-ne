export const PLUGIN_NAME = "token-ne-omp-session-reporter";
export const PLUGIN_VERSION = "0.1.0";

export interface ReporterSettings {
  enabled: boolean;
  gatewayUrl: string;
  systemApiKey: string;
  reportTitle: boolean;
  reportCwd: boolean;
}

export interface SessionSnapshot {
  sessionId: string;
  title?: string;
  titleSource?: string;
  cwd?: string;
  model?: string;
  provider?: string;
  thinkingLevel?: string;
  status: "active" | "idle" | "ended";
  startedAt?: string;
  lastActivityAt?: string;
  endedAt?: string;
  agentKind?: "main" | "sub";
  agentName?: string;
  metadata?: Record<string, unknown>;
}

export interface ConversationReportBody {
  omp_session_id: string;
  client_name: "omp";
  client_version: string;
  title?: string;
  title_source?: "user" | "auto";
  cwd?: string;
  project_label?: string;
  agent_kind?: "main" | "sub";
  agent_name?: string;
  model?: string;
  provider?: string;
  thinking_level?: string;
  status: "active" | "idle" | "ended";
  started_at?: string;
  last_activity_at?: string;
  ended_at?: string;
  metadata?: Record<string, unknown>;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const REPORT_METADATA_KEYS = ["context_used", "context_window"] as const;
const MAX_TITLE_RUNES = 512;

function sanitizeTitle(value: string): string {
  const cleaned = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim();
  return Array.from(cleaned).slice(0, MAX_TITLE_RUNES).join("").trim();
}

function reportMetadata(value: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!value) return undefined;
  const out: Record<string, unknown> = {};
  for (const key of REPORT_METADATA_KEYS) {
    if (Object.prototype.hasOwnProperty.call(value, key)) out[key] = value[key];
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function normalizeOrigin(raw: string | undefined | null): string {
  const value = (raw ?? "").trim();
  if (!value) return "";
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return "";
    return url.origin + url.pathname.replace(/\/+$/, "");
  } catch {
    return "";
  }
}

export function settingsFromRecord(record: Record<string, unknown>, env: Record<string, string | undefined> = {}): ReporterSettings {
  const pickString = (key: string, fallback: string) => {
    const value = record[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
    return fallback.trim();
  };
  const pickBool = (key: string, fallback: boolean) => {
    const value = record[key];
    if (typeof value === "boolean") return value;
    if (typeof value === "string") return value === "true" || value === "1" || value === "yes";
    return fallback;
  };
  return {
    enabled: pickBool("enabled", true),
    gatewayUrl:
      normalizeOrigin(pickString("gateway_url", "")) ||
      normalizeOrigin(env.TOKENNE_URL ?? ""),
    systemApiKey: pickString("system_api_key", env.TOKENNE_SYSTEM_API_KEY ?? ""),
    reportTitle: pickBool("report_title", false),
    reportCwd: pickBool("report_cwd", true),
  };
}

export function buildReport(snapshot: SessionSnapshot, settings: ReporterSettings): ConversationReportBody | null {
  if (!settings.enabled) return null;
  const sessionId = snapshot.sessionId.trim().toLowerCase();
  if (!UUID_RE.test(sessionId)) return null;
  const report: ConversationReportBody = {
    omp_session_id: sessionId,
    client_name: "omp",
    client_version: PLUGIN_VERSION,
    status: snapshot.status,
  };
  if (snapshot.startedAt) report.started_at = snapshot.startedAt;
  if (snapshot.lastActivityAt) report.last_activity_at = snapshot.lastActivityAt;
  if (snapshot.endedAt) report.ended_at = snapshot.endedAt;
  if (snapshot.model) report.model = snapshot.model;
  if (snapshot.provider) report.provider = snapshot.provider;
  if (snapshot.thinkingLevel) report.thinking_level = snapshot.thinkingLevel;
  if (snapshot.agentKind) report.agent_kind = snapshot.agentKind;
  if (snapshot.agentName) report.agent_name = snapshot.agentName;
  if (settings.reportTitle && snapshot.title && snapshot.titleSource === "user") {
    const title = sanitizeTitle(snapshot.title);
    if (title) {
      report.title = title;
      report.title_source = "user";
    }
  }
  if (settings.reportCwd && snapshot.cwd) {
    const label = basename(snapshot.cwd);
    if (label) {
      report.cwd = label;
      report.project_label = label;
    }
  }
  const metadata = reportMetadata(snapshot.metadata);
  if (metadata) report.metadata = metadata;
  return report;
}

export function basename(path: string): string {
  const parts = path.replace(/\\/g, "/").split("/").filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : "";
}

export interface ReportQueueOptions {
  send: (body: ConversationReportBody, signal?: AbortSignal) => Promise<void>;
  maxPending?: number;
  retryDelayMs?: (attempt: number) => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface ReportQueue {
  enqueue(body: ConversationReportBody): void;
  flush(): Promise<void>;
  close(): void;
  readonly size: number;
}

/**
 * Bounded single-flight queue: callers never await a network round trip, the
 * latest pending report per session supersedes older pending ones, and a failed
 * send is retried a few times before being dropped. The queue never throws.
 */
export function createReportQueue(options: ReportQueueOptions): ReportQueue {
  const maxPending = options.maxPending ?? 16;
  const retryDelayMs = options.retryDelayMs ?? ((attempt) => 500 * 2 ** attempt);
  const pending: ConversationReportBody[] = [];
  let activeDrain: Promise<void> | null = null;
  let activeController: AbortController | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retryResolve: (() => void) | null = null;
  let closed = false;
  let resolveClose: (() => void) | null = null;
  const closeSignal = new Promise<void>((resolve) => {
    resolveClose = resolve;
  });

  const sleepWithClose = (ms: number): Promise<void> => {
    if (options.sleep) return Promise.race([options.sleep(ms), closeSignal]);
    return new Promise<void>((resolve) => {
      retryResolve = resolve;
      retryTimer = setTimeout(() => {
        retryTimer = null;
        retryResolve = null;
        resolve();
      }, ms);
    });
  };

  const cancelRetry = () => {
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
    const resolve = retryResolve;
    retryResolve = null;
    resolve?.();
  };

  const drain = (): Promise<void> => {
    if (activeDrain) return activeDrain;
    activeDrain = (async () => {
      while (!closed && pending.length > 0) {
        const body = pending.shift() as ConversationReportBody;
        for (let attempt = 0; attempt < 3; attempt++) {
          if (closed) break;
          const controller = new AbortController();
          activeController = controller;
          try {
            await options.send(body, controller.signal);
            if (activeController === controller) activeController = null;
            break;
          } catch {
            if (activeController === controller) activeController = null;
            if (closed || controller.signal.aborted || attempt === 2) break;
            await sleepWithClose(retryDelayMs(attempt));
          }
        }
      }
    })().finally(() => {
      activeDrain = null;
      if (!closed && pending.length > 0) void drain();
    });
    return activeDrain;
  };

  return {
    enqueue(body: ConversationReportBody) {
      if (closed) return;
      const existing = pending.findIndex((item) => item.omp_session_id === body.omp_session_id);
      if (existing >= 0) pending.splice(existing, 1);
      if (pending.length >= maxPending) pending.shift();
      pending.push(body);
      void drain();
    },
    flush() {
      return drain();
    },
    close() {
      closed = true;
      pending.length = 0;
      activeController?.abort();
      activeController = null;
      cancelRetry();
      resolveClose?.();
      resolveClose = null;
    },
    get size() {
      return pending.length;
    },
  };
}

export async function sendReport(
  origin: string,
  apiKey: string,
  body: ConversationReportBody,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
  timeoutMs = 5000,
): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  if (signal?.aborted) controller.abort();
  else signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const response = await fetchImpl(`${origin}/api/conversation-reports`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`token-ne report failed with HTTP ${response.status}`);
    }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}
