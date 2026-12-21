import { getPluginSettings } from "@oh-my-pi/pi-coding-agent";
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
  let latestCtx: ExtensionContextLike | null = null;

  const titleSourceOf = (ctx: ExtensionContextLike): string | undefined => {
    const direct = ctx.sessionManager?.titleSource ?? ctx.sessionManager?.getTitleSource?.();
    if (direct) return direct;
    const header = ctx.sessionManager?.getHeader?.();
    return typeof header?.titleSource === "string" ? header.titleSource : undefined;
  };

  const ensureQueue = (): ReportQueue => {
    if (queue) return queue;
    queue = createReportQueue({
      send: (body) => {
        const current = settings;
        if (!current?.gatewayUrl || !current.systemApiKey) {
          return Promise.reject(new Error("token-ne reporter is not configured"));
        }
        return sendReport(current.gatewayUrl, current.systemApiKey, body);
      },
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

  const report = (ctx: ExtensionContextLike, status: SessionSnapshot["status"], target: ReportQueue | null = queue) => {
    if (!settings?.gatewayUrl || !settings.systemApiKey || !target) return;
    if (ctx.agent?.kind === "sub") return;
    const body = buildReport(snapshot(ctx, status), settings);
    if (body) target.enqueue(body);
  };

  pi.on("session_start", async (_event, ctx) => {
    startedAt = new Date().toISOString();
    sessionId = ctx.sessionManager?.getSessionId?.() ?? "";
    if (ctx.agent?.kind === "sub") return;
    latestCtx = ctx;
    settings = await loadSettings(ctx.sessionManager?.getCwd?.() ?? ctx.cwd ?? process.cwd());
    if (!settings.gatewayUrl || !settings.systemApiKey) {
      pi.logger?.debug?.("token-ne reporter: gateway_url or system_api_key is not configured; reporting disabled");
      return;
    }
    ensureQueue();
    report(ctx, "active");
    heartbeat = ctx.setInterval?.(() => {
      if (latestCtx) report(latestCtx, "active");
    }, 30_000) ?? null;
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
    startedAt = new Date().toISOString();
    sessionId = ctx.sessionManager?.getSessionId?.() ?? "";
    if (ctx.agent?.kind === "sub") return;
    latestCtx = ctx;
    settings = await loadSettings(ctx.sessionManager?.getCwd?.() ?? ctx.cwd ?? process.cwd());
    if (!settings.gatewayUrl || !settings.systemApiKey) return;
    ensureQueue();
    report(ctx, "active");
  });

  pi.on("session_branch", async (_event, ctx) => {
    startedAt = new Date().toISOString();
    sessionId = ctx.sessionManager?.getSessionId?.() ?? "";
    if (ctx.agent?.kind === "sub") return;
    latestCtx = ctx;
    settings = await loadSettings(ctx.sessionManager?.getCwd?.() ?? ctx.cwd ?? process.cwd());
    if (!settings.gatewayUrl || !settings.systemApiKey) return;
    ensureQueue();
    report(ctx, "active");
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    if (ctx.agent?.kind === "sub") return;
    latestCtx = ctx;
    if (heartbeat && ctx.clearTimer) ctx.clearTimer(heartbeat);
    heartbeat = null;
    const current = queue;
    queue = null;
    if (!current) return;
    report(ctx, "ended", current);
    // OMP gives session_shutdown handlers a 2 second budget. Give the ended
    // report most of that window, then stop accepting new work.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, 1500);
    });
    try {
      await Promise.race([current.flush(), timeout]);
    } finally {
      clearTimeout(timer);
      current.close();
    }
  });
}
