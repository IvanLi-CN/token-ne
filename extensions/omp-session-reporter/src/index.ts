import { getPluginSettings } from "@oh-my-pi/pi-coding-agent/extensibility/plugins";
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

type QueueDestination = { gatewayUrl: string; systemApiKey: string };
type RetiredQueue = { queue: ReportQueue; destination: QueueDestination; adopted: boolean };
type PendingInitialReport = { clear: () => void };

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

async function loadSettingsBounded(cwd: string, ms: number): Promise<ReporterSettings> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<ReporterSettings>((resolve) => {
    timer = setTimeout(() => resolve(settingsFromRecord({}, process.env)), ms);
  });
  try {
    return await Promise.race([loadSettings(cwd), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export default function tokenNeSessionReporter(pi: ExtensionApiLike) {
  let settings: ReporterSettings | null = null;
  let heartbeat: { handle: unknown; ctx: ExtensionContextLike } | null = null;
  let startedAt: string | undefined;
  const startedAtBySession = new Map<string, string>();
  let sessionId = "";
  let queue: ReportQueue | null = null;
  let queueDestination: QueueDestination | null = null;
  const retiredQueues = new Set<RetiredQueue>();
  let latestCtx: ExtensionContextLike | null = null;
  let switching = false;
  let activation: Promise<void> | null = null;
  let activationGeneration = 0;
  let pendingInitialReport: PendingInitialReport | null = null;

  const sessionIdOf = (ctx: ExtensionContextLike) => ctx.sessionManager?.getSessionId?.() ?? "";

  const ensureStartedAt = (id: string): string => {
    if (!id) return startedAt ?? new Date().toISOString();
    const existing = startedAtBySession.get(id);
    if (existing) return existing;
    const now = new Date().toISOString();
    startedAtBySession.set(id, now);
    return now;
  };

  const matchesActiveSession = (ctx: ExtensionContextLike) => {
    const id = sessionIdOf(ctx);
    return id !== "" && id === sessionId;
  };

  const titleSourceOf = (ctx: ExtensionContextLike): string | undefined => {
    const direct = ctx.sessionManager?.titleSource ?? ctx.sessionManager?.getTitleSource?.();
    if (direct) return direct;
    const header = ctx.sessionManager?.getHeader?.();
    return typeof header?.titleSource === "string" ? header.titleSource : undefined;
  };

  const retireQueue = () => {
    const previous = queue;
    const destination = queueDestination;
    queue = null;
    queueDestination = null;
    if (previous && destination) {
      // Let the old queue drain to its original destination, then close it.
      // New reports must never be sent to a gateway/key from another session.
      const entry: RetiredQueue = { queue: previous, destination, adopted: false };
      retiredQueues.add(entry);
      const finish = () => {
        if (entry.adopted) return;
        retiredQueues.delete(entry);
        previous.close();
      };
      void previous.flush().then(finish, finish);
    }
  };

  const closeRetiredQueues = () => {
    for (const entry of retiredQueues) {
      entry.adopted = true;
      entry.queue.close();
    }
    retiredQueues.clear();
  };

  const ensureQueue = (current: ReporterSettings): ReportQueue => {
    const destination: QueueDestination = {
      gatewayUrl: current.gatewayUrl,
      systemApiKey: current.systemApiKey,
    };
    if (
      queue &&
      queueDestination?.gatewayUrl === destination.gatewayUrl &&
      queueDestination.systemApiKey === destination.systemApiKey
    ) {
      return queue;
    }
    for (const entry of retiredQueues) {
      if (
        entry.destination.gatewayUrl === destination.gatewayUrl &&
        entry.destination.systemApiKey === destination.systemApiKey
      ) {
        retireQueue();
        entry.adopted = true;
        retiredQueues.delete(entry);
        queue = entry.queue;
        queueDestination = destination;
        return queue;
      }
    }
    retireQueue();
    queueDestination = destination;
    queue = createReportQueue({
      send: (body, signal) =>
        sendReport(destination.gatewayUrl, destination.systemApiKey, body, fetch, signal),
    });
    return queue;
  };

  const snapshot = (ctx: ExtensionContextLike, status: SessionSnapshot["status"]): SessionSnapshot => {
    const id = sessionIdOf(ctx) || sessionId;
    sessionId = id;
    const now = new Date().toISOString();
    const started = ensureStartedAt(id) || now;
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
      startedAt: started,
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

  const stopHeartbeat = () => {
    if (!heartbeat) return;
    heartbeat.ctx.clearTimer?.(heartbeat.handle);
    heartbeat = null;
  };

  const clearPendingInitialReport = () => {
    pendingInitialReport?.clear();
    pendingInitialReport = null;
  };

  const startHeartbeat = (ctx: ExtensionContextLike) => {
    stopHeartbeat();
    const handle = ctx.setInterval?.(() => {
      if (!switching && latestCtx && matchesActiveSession(latestCtx)) report(latestCtx, "active");
    }, 30_000);
    if (handle !== undefined && handle !== null) {
      heartbeat = { handle, ctx };
    }
  };

  // OMP restores model/thinking/context after session_switch and session_branch
  // handlers return. Defer the first snapshot to the next macrotask so it
  // reports the restored session instead of the previous session's metadata.
  const scheduleInitialReport = (ctx: ExtensionContextLike, generation: number) => {
    clearPendingInitialReport();
    const run = () => {
      pendingInitialReport = null;
      if (generation !== activationGeneration || switching) return;
      if (!latestCtx || !matchesActiveSession(latestCtx)) return;
      report(latestCtx, "active");
      startHeartbeat(latestCtx);
    };
    const handle = ctx.setTimeout?.(run, 0);
    if (handle !== undefined && handle !== null) {
      pendingInitialReport = { clear: () => ctx.clearTimer?.(handle) };
      return;
    }
    const fallback = setTimeout(run, 0);
    pendingInitialReport = { clear: () => clearTimeout(fallback) };
  };

  const activateSession = async (
    ctx: ExtensionContextLike,
    generation: number,
    deferInitialReport: boolean,
  ) => {
    if (ctx.agent?.kind === "sub" || generation !== activationGeneration) return;
    clearPendingInitialReport();
    stopHeartbeat();
    try {
      const nextSettings = await loadSettings(ctx.sessionManager?.getCwd?.() ?? ctx.cwd ?? process.cwd());
      if (generation !== activationGeneration) return;
      const id = sessionIdOf(ctx);
      startedAt = ensureStartedAt(id);
      sessionId = id;
      latestCtx = ctx;
      settings = nextSettings;
      if (!settings.enabled || !settings.gatewayUrl || !settings.systemApiKey) {
        retireQueue();
        pi.logger?.debug?.("token-ne reporter: disabled or gateway_url/system_api_key is not configured");
        return;
      }
      ensureQueue(settings);
      if (deferInitialReport) {
        scheduleInitialReport(ctx, generation);
      } else {
        report(ctx, "active");
        startHeartbeat(ctx);
      }
    } finally {
      if (generation === activationGeneration) switching = false;
    }
  };

  const runActivation = (ctx: ExtensionContextLike, deferInitialReport = false) => {
    if (ctx.agent?.kind === "sub") return Promise.resolve();
    const generation = ++activationGeneration;
    switching = true;
    const previous = activation ?? Promise.resolve();
    const promise = previous
      .catch(() => {})
      .then(() => activateSession(ctx, generation, deferInitialReport));
    activation = promise;
    promise.then(
      () => {
        if (activation === promise) activation = null;
      },
      () => {
        if (activation === promise) activation = null;
      },
    );
    return promise;
  };

  pi.on("session_start", async (_event, ctx) => {
    await runActivation(ctx);
  });

  pi.on("turn_end", (_event, ctx) => {
    if (switching || ctx.agent?.kind === "sub" || !matchesActiveSession(ctx)) return;
    latestCtx = ctx;
    report(ctx, "active");
  });

  pi.on("agent_end", (_event, ctx) => {
    if (switching || ctx.agent?.kind === "sub" || !matchesActiveSession(ctx)) return;
    latestCtx = ctx;
    report(ctx, "active");
  });

  pi.on("session_switch", async (_event, ctx) => {
    await runActivation(ctx, true);
  });

  pi.on("session_branch", async (_event, ctx) => {
    await runActivation(ctx, true);
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    if (ctx.agent?.kind === "sub") return;
    activationGeneration++;
    switching = true;
    stopHeartbeat();
    clearPendingInitialReport();
    latestCtx = ctx;
    const current = queue;
    queue = null;
    queueDestination = null;
    current?.close();
    closeRetiredQueues();
    const ctxSessionId = sessionIdOf(ctx);
    let endedSettings = settings;
    if (sessionId !== ctxSessionId || !endedSettings) {
      endedSettings = await loadSettingsBounded(
        ctx.sessionManager?.getCwd?.() ?? ctx.cwd ?? process.cwd(),
        400,
      );
    }
    if (!endedSettings.enabled || !endedSettings.gatewayUrl || !endedSettings.systemApiKey) return;
    sessionId = ctxSessionId;
    settings = endedSettings;
    ensureStartedAt(ctxSessionId);
    const body = bodyFor(ctx, "ended");
    if (!body) return;
    // OMP gives session_shutdown handlers a 2 second budget. Abort the old
    // queue, send the ended snapshot directly, and bound it to 1.5 seconds.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    try {
      await sendReport(
        endedSettings.gatewayUrl,
        endedSettings.systemApiKey,
        body,
        fetch,
        controller.signal,
      );
    } catch {
      // Best-effort shutdown report; never delay or fail session teardown.
    } finally {
      clearTimeout(timer);
    }
  });
}
