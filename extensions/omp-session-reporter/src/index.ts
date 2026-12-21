import { getPluginSettings } from "@oh-my-pi/pi-coding-agent";
import {
  buildReport,
  type ConversationReportBody,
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
  sessionManager?: {
    getSessionId?: () => string;
    getCwd?: () => string | undefined;
    titleSource?: string;
    getTitleSource?: () => string | undefined;
    getHeader?: () => Record<string, unknown>;
  };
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
    const loaded = await getPluginSettings(PLUGIN_NAME, cwd);
    if (loaded && typeof loaded === "object") record = loaded;
  } catch {
    // A host that cannot resolve plugin settings still allows the environment
    // fallbacks below to configure the plugin.
  }
  return settingsFromRecord(record, process.env);
}

export default function tokenNeSessionReporter(pi: ExtensionApiLike) {
  let settings: ReporterSettings | null = null;
  let heartbeat: unknown = null;
  let startedAt: string | undefined;
  let sessionId = "";
  let queue: ReportQueue | null = null;
  let queueDestination: { gatewayUrl: string; systemApiKey: string } | null = null;
  let latestCtx: ExtensionContextLike | null = null;

  const titleSourceOf = (ctx: ExtensionContextLike): string | undefined => {
    const direct = ctx.sessionManager?.titleSource ?? ctx.sessionManager?.getTitleSource?.();
    if (direct) return direct;
    const header = ctx.sessionManager?.getHeader?.();
    return typeof header?.titleSource === "string" ? header.titleSource : undefined;
  };

  const ensureQueue = (current: ReporterSettings): ReportQueue => {
    const destination = { gatewayUrl: current.gatewayUrl, systemApiKey: current.systemApiKey };
    if (
      queue &&
      queueDestination?.gatewayUrl === destination.gatewayUrl &&
      queueDestination.systemApiKey === destination.systemApiKey
    ) {
      return queue;
    }
    const previous = queue;
    if (previous) {
      // Let the old queue drain to its original destination, then close it.
      // New reports must never be sent to a gateway/key from another session.
      void previous.flush().then(
        () => previous.close(),
        () => previous.close(),
      );
    }
    queueDestination = destination;
    queue = createReportQueue({
      send: (body, signal) =>
        sendReport(destination.gatewayUrl, destination.systemApiKey, body, fetch, signal),
    });
    return queue;
  };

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
      titleSource: titleSourceOf(ctx),
      cwd: ctx.sessionManager?.getCwd?.() ?? ctx.cwd,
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

  const bodyFor = (ctx: ExtensionContextLike, status: SessionSnapshot["status"]): ConversationReportBody | null => {
    if (!settings?.enabled || !settings.gatewayUrl || !settings.systemApiKey) return null;
    return buildReport(snapshot(ctx, status), settings);
  };

  const report = (
    ctx: ExtensionContextLike,
    status: SessionSnapshot["status"],
    target: ReportQueue | null = queue,
  ) => {
    if (!target || ctx.agent?.kind === "sub") return;
    const body = bodyFor(ctx, status);
    if (body) target.enqueue(body);
  };

  const stopHeartbeat = (ctx: ExtensionContextLike) => {
    if (heartbeat && ctx.clearTimer) ctx.clearTimer(heartbeat);
    heartbeat = null;
  };

  const startHeartbeat = (ctx: ExtensionContextLike) => {
    stopHeartbeat(ctx);
    heartbeat =
      ctx.setInterval?.(() => {
        if (latestCtx) report(latestCtx, "active");
      }, 30_000) ?? null;
  };

  const activateSession = async (ctx: ExtensionContextLike) => {
    if (ctx.agent?.kind === "sub") return;
    startedAt = new Date().toISOString();
    sessionId = ctx.sessionManager?.getSessionId?.() ?? "";
    latestCtx = ctx;
    stopHeartbeat(ctx);
    settings = await loadSettings(ctx.sessionManager?.getCwd?.() ?? ctx.cwd ?? process.cwd());
    if (!settings.enabled || !settings.gatewayUrl || !settings.systemApiKey) {
      pi.logger?.debug?.("token-ne reporter: disabled or gateway_url/system_api_key is not configured");
      return;
    }
    ensureQueue(settings);
    report(ctx, "active");
    startHeartbeat(ctx);
  };

  pi.on("session_start", async (_event, ctx) => {
    await activateSession(ctx);
  });

  pi.on("turn_end", (_event, ctx) => {
    if (ctx.agent?.kind === "sub") return;
    latestCtx = ctx;
    report(ctx, "active");
  });

  pi.on("agent_end", (_event, ctx) => {
    if (ctx.agent?.kind === "sub") return;
    latestCtx = ctx;
    report(ctx, "active");
  });

  pi.on("session_switch", async (_event, ctx) => {
    await activateSession(ctx);
  });

  pi.on("session_branch", async (_event, ctx) => {
    await activateSession(ctx);
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    if (ctx.agent?.kind === "sub") return;
    latestCtx = ctx;
    stopHeartbeat(ctx);
    const current = queue;
    queue = null;
    queueDestination = null;
    current?.close();
    if (!settings?.enabled || !settings.gatewayUrl || !settings.systemApiKey) return;
    const body = bodyFor(ctx, "ended");
    if (!body) return;
    // OMP gives session_shutdown handlers a 2 second budget. Abort the old
    // queue, send the ended snapshot directly, and bound it to 1.5 seconds.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    try {
      await sendReport(settings.gatewayUrl, settings.systemApiKey, body, fetch, controller.signal);
    } catch {
      // Best-effort shutdown report; never delay or fail session teardown.
    } finally {
      clearTimeout(timer);
    }
  });
}
