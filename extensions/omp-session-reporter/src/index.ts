import {
  buildReport,
  createReportQueue,
  PLUGIN_NAME,
  type ReportQueue,
  type ReporterSettings,
  type SessionSnapshot,
  sendReport,
  settingsFromRecord,
} from "./reporter";

type ExtensionContextLike = {
  cwd?: string;
  agent?: { kind?: "main" | "sub"; name?: string; parentId?: string };
  model?: { id?: string; model?: string; provider?: string };
  sessionManager?: { getSessionId?: () => string; getHeader?: () => Record<string, unknown> };
  getContextUsage?: () => { tokens?: number; limit?: number; contextWindow?: number } | undefined;
  getContextBreakdown?: () => Promise<Record<string, unknown>> | Record<string, unknown>;
  setInterval?: (fn: () => void, ms: number) => unknown;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
};

type ExtensionApiLike = {
  on: (event: string, handler: (event: unknown, ctx: ExtensionContextLike) => unknown) => void;
  getSessionName?: () => string | undefined;
  getThinkingLevel?: () => string | undefined;
  logger?: { debug?: (...args: unknown[]) => void; warn?: (...args: unknown[]) => void };
};

async function loadSettings(cwd: string): Promise<ReporterSettings> {
  let record: Record<string, unknown> = {};
  try {
    // The settings host only exists inside the OMP runtime, so this module
    // specifier cannot be resolved by a static import at author time.
    const moduleId = "@oh-my-pi/pi-coding-agent/extensibility/plugins/loader";
    const loader = (await import(/* @vite-ignore */ moduleId)) as { getPluginSettings?: (name: string, cwd: string) => Promise<Record<string, unknown>> };
    if (typeof loader.getPluginSettings === "function") {
      const loaded = await loader.getPluginSettings(PLUGIN_NAME, cwd);
      if (loaded && typeof loaded === "object") record = loaded;
    }
  } catch {
    // Older hosts or a standalone load expose no plugin settings module; the
    // environment fallbacks below still configure the plugin.
  }
  return settingsFromRecord(record, process.env);
}

export default function tokenNeSessionReporter(pi: ExtensionApiLike) {
  let settings: ReporterSettings | null = null;
  let heartbeat: unknown = null;
  let startedAt: string | undefined;
  let sessionId = "";
  let queue: ReportQueue | null = null;

  const snapshot = (ctx: ExtensionContextLike, status: SessionSnapshot["status"]): SessionSnapshot => {
    const id = ctx.sessionManager?.getSessionId?.() ?? sessionId;
    sessionId = id;
    const now = new Date().toISOString();
    const usage = ctx.getContextUsage?.();
    const model = ctx.model;
    const agent = ctx.agent;
    return {
      sessionId: id,
      title: pi.getSessionName?.(),
      cwd: ctx.cwd,
      model: model?.id ?? model?.model,
      provider: model?.provider,
      thinkingLevel: pi.getThinkingLevel?.(),
      status,
      startedAt: startedAt ?? now,
      lastActivityAt: now,
      endedAt: status === "ended" ? now : undefined,
      agentKind: agent?.kind,
      agentName: agent?.name,
      metadata: {
        context_used: usage?.tokens ?? null,
        context_window: usage?.limit ?? usage?.contextWindow ?? null,
      },
    };
  };

  const report = (ctx: ExtensionContextLike, status: SessionSnapshot["status"]) => {
    if (!settings || !queue) return;
    if (ctx.agent?.kind === "sub") return;
    const body = buildReport(snapshot(ctx, status), settings);
    if (body) queue.enqueue(body);
  };

  pi.on("session_start", async (_event, ctx) => {
    startedAt = new Date().toISOString();
    sessionId = ctx.sessionManager?.getSessionId?.() ?? "";
    settings = await loadSettings(ctx.cwd ?? process.cwd());
    if (!settings.gatewayUrl || !settings.systemApiKey) {
      pi.logger?.debug?.("token-ne reporter: gateway_url or system_api_key is not configured; reporting disabled");
      return;
    }
    const current = settings;
    queue = createReportQueue({
      send: (body) => sendReport(current.gatewayUrl, current.systemApiKey, body),
    });
    report(ctx, "active");
    heartbeat = ctx.setInterval?.(() => report(ctx, "active"), 30_000) ?? null;
  });

  pi.on("turn_end", (_event, ctx) => {
    report(ctx, "active");
  });

  pi.on("agent_end", (_event, ctx) => {
    report(ctx, "active");
  });

  pi.on("session_switch", (_event, ctx) => {
    startedAt = new Date().toISOString();
    sessionId = ctx.sessionManager?.getSessionId?.() ?? "";
    report(ctx, "active");
  });

  pi.on("session_branch", (_event, ctx) => {
    startedAt = new Date().toISOString();
    sessionId = ctx.sessionManager?.getSessionId?.() ?? "";
    report(ctx, "active");
  });

  pi.on("session_shutdown", (_event, ctx) => {
    if (heartbeat && ctx.clearTimer) ctx.clearTimer(heartbeat);
    heartbeat = null;
    report(ctx, "ended");
    queue?.close();
  });
}
