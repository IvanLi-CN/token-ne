import {
  isLiveTopicName,
  type LiveFrame,
  type LiveRecordsPayload,
  type LiveTopicName,
  type LiveTopicSpec,
  type LiveUnavailable,
  mergeRecordsPayload,
  recordsLimit,
  topicsKey,
} from "./contract";
import { type LiveStreamHandle, type OpenLiveStream, openLiveStream } from "./transport";

export type LiveStatus =
  | "connecting"
  | "live"
  | "stale"
  | "offline"
  | "reconnecting"
  | "stopped"
  | "unauthorized";

export interface LiveTiming {
  /** No frame for this long marks the topic (and the strip) stale. */
  staleMs: number;
  /** No frame and no reconnect this long shows the offline banner. */
  offlineMs: number;
  /** Server heartbeats every 15s; two missed beats drop the socket. */
  heartbeatTimeoutMs: number;
  backoffBaseMs: number;
  backoffMaxMs: number;
  /** Continuous disconnection for this long stops automatic reconnects. */
  giveUpMs: number;
  /** Render tick. `now` and every timing field advance only on these aligned ticks. */
  tickMs: number;
}

export const defaultLiveTiming: LiveTiming = {
  staleMs: 10_000,
  offlineMs: 120_000,
  heartbeatTimeoutMs: 30_000,
  backoffBaseMs: 2_000,
  backoffMaxMs: 30_000,
  giveUpMs: 600_000,
  tickMs: 500,
};

export interface LiveTopicState {
  payload: unknown;
  cursor: string | null;
  unavailable: LiveUnavailable | null;
  /** When the last snapshot was applied; cached data is labelled with it. */
  snapshotAt: number | null;
  receivedAt: number | null;
}

export interface LiveStreamState {
  status: LiveStatus;
  now: number;
  startedAt: number | null;
  connected: boolean;
  attempts: number;
  nextRetryAt: number | null;
  disconnectedSince: number | null;
  disconnectReason: string | null;
  lastMessageAt: number | null;
  lastFrameAt: number | null;
  resume: string | null;
  topics: Partial<Record<LiveTopicName, LiveTopicState>>;
  announcement: string;
  announcementSeq: number;
  unauthorized: boolean;
  stopped: boolean;
}

export interface LiveEngineOptions {
  topics: readonly LiveTopicSpec[];
  timing?: Partial<LiveTiming>;
  open?: OpenLiveStream;
  now?: () => number;
}

export interface LiveEngine {
  getState(): LiveStreamState;
  subscribe(listener: () => void): () => void;
  start(): void;
  setTopics(topics: readonly LiveTopicSpec[]): void;
  reconnect(): void;
  retryTopic(topic: LiveTopicName): void;
  dispose(): void;
  topicSpec(topic: LiveTopicName): LiveTopicSpec | undefined;
}

export function topicStateStale(
  topic: LiveTopicState | undefined,
  state: LiveStreamState,
  timing: LiveTiming = defaultLiveTiming,
): boolean {
  if (!topic) return false;
  const since = topic.receivedAt ?? state.startedAt;
  return since !== null && state.now - since > timing.staleMs;
}

const statusAnnouncements: Record<LiveStatus, string> = {
  connecting: "正在连接实时通道。",
  live: "实时数据已恢复。",
  stale: "实时数据已超过 10 秒没有更新。",
  offline: "实时数据离线，正在显示上次快照。",
  reconnecting: "实时连接已断开，正在重连。",
  stopped: "自动重连已停止，请手动重连。",
  unauthorized: "管理员会话已失效，自动重连已停止。",
};

function initialTopic(): LiveTopicState {
  return {
    payload: undefined,
    cursor: null,
    unavailable: null,
    snapshotAt: null,
    receivedAt: null,
  };
}

/**
 * Connection state machine of the live channel. It is framework-free so the
 * reconnect, stale, offline and cached-snapshot behaviour can be tested with
 * fake timers; the page only subscribes to its snapshot.
 */
export function createLiveEngine(options: LiveEngineOptions): LiveEngine {
  const timing: LiveTiming = { ...defaultLiveTiming, ...options.timing };
  const clock = options.now ?? (() => Date.now());
  const open = options.open ?? openLiveStream;
  const listeners = new Set<() => void>();

  let specs = [...options.topics];
  let specByName = new Map(specs.map((spec) => [spec.name, spec]));
  let topics: Partial<Record<LiveTopicName, LiveTopicState>> = {};
  for (const spec of specs) topics[spec.name] = initialTopic();

  let started = false;
  let disposed = false;
  let handle: LiveStreamHandle | null = null;
  let retryTimer: number | null = null;
  let tickTimer: number | null = null;

  let startedAt: number | null = null;
  let connected = false;
  let attempts = 0;
  let nextRetryAt: number | null = null;
  let disconnectedSince: number | null = null;
  let disconnectReason: string | null = null;
  let lastMessageAt: number | null = null;
  let lastFrameAt: number | null = null;
  let lastCursor: string | null = null;
  let status: LiveStatus = "connecting";
  let unauthorized = false;
  let stopped = false;
  let announcement = statusAnnouncements.connecting;
  let announcementSeq = 0;
  let snapshot: LiveStreamState;
  // The render clock: SSE frames update payloads but never advance `now`,
  // so every elapsed/age/countdown field steps together on one tick.
  let renderNow = clock();

  const deriveStatus = (at: number): LiveStatus => {
    if (unauthorized) return "unauthorized";
    if (stopped) return "stopped";
    if (lastFrameAt !== null && at - lastFrameAt > timing.offlineMs) return "offline";
    if (disconnectedSince !== null && at - disconnectedSince > timing.offlineMs) return "offline";
    if (disconnectedSince !== null) return "reconnecting";
    if (lastFrameAt !== null && at - lastFrameAt > timing.staleMs) return "stale";
    if (lastFrameAt !== null) return "live";
    return "connecting";
  };

  const buildSnapshot = (at: number): LiveStreamState => {
    const previous = status;
    status = deriveStatus(at);
    if (status !== previous) {
      announcement = statusAnnouncements[status];
      announcementSeq += 1;
    }
    return {
      status,
      now: renderNow,
      startedAt,
      connected,
      attempts,
      nextRetryAt,
      disconnectedSince,
      disconnectReason,
      lastMessageAt,
      lastFrameAt,
      resume: lastCursor,
      topics: { ...topics },
      announcement,
      announcementSeq,
      unauthorized,
      stopped,
    };
  };
  snapshot = buildSnapshot(renderNow);

  const emit = (at = renderNow) => {
    snapshot = buildSnapshot(at);
    for (const listener of listeners) listener();
  };

  const clearRetry = () => {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  const closeHandle = () => {
    const current = handle;
    handle = null;
    connected = false;
    current?.close();
  };

  const scheduleRetry = (reason: string) => {
    if (disposed) return;
    if (unauthorized || stopped) {
      closeHandle();
      emit();
      return;
    }
    closeHandle();
    const at = clock();
    if (disconnectedSince === null) disconnectedSince = at;
    attempts += 1;
    disconnectReason = reason;
    nextRetryAt = null;
    const elapsed = at - disconnectedSince;
    if (elapsed >= timing.giveUpMs) {
      stopped = true;
      emit();
      return;
    }
    const delay = Math.min(timing.backoffBaseMs * 2 ** (attempts - 1), timing.backoffMaxMs);
    nextRetryAt = at + delay;
    emit();
    clearRetry();
    retryTimer = setTimeout(() => {
      retryTimer = null;
      connect();
    }, delay);
  };

  const connect = () => {
    if (disposed || unauthorized || stopped) return;
    clearRetry();
    closeHandle();
    nextRetryAt = null;
    emit();
    try {
      handle = open({
        topics: specs,
        resume: lastCursor,
        onOpen: () => {
          connected = true;
          emit();
        },
        onHeartbeat: () => {
          lastMessageAt = clock();
          emit();
        },
        onFrame: (frame: LiveFrame) => applyFrame(frame),
        onError: (error) => {
          if (!error.retryable) {
            unauthorized = true;
            stopped = true;
            closeHandle();
            disconnectReason = error.message;
            emit();
            return;
          }
          scheduleRetry(error.message);
        },
        onClose: () => scheduleRetry("实时通道已关闭。"),
      });
    } catch (error) {
      scheduleRetry(error instanceof Error ? error.message : "无法建立实时通道。");
    }
  };

  const applyFrame = (frame: LiveFrame) => {
    if (!isLiveTopicName(frame.topic)) return;
    if (!specByName.has(frame.topic)) return;
    const at = clock();
    const existing = topics[frame.topic] ?? initialTopic();
    if (frame.type === "unavailable") {
      topics[frame.topic] = {
        ...existing,
        cursor: frame.cursor || existing.cursor,
        unavailable: {
          code: frame.error_code ?? "unavailable",
          message: frame.message ?? "该数据区域暂不可用。",
        },
      };
    } else {
      const payload =
        frame.topic === "live.records" && frame.type !== "snapshot"
          ? mergeRecordsPayload(
              existing.payload as LiveRecordsPayload | undefined,
              frame.payload as LiveRecordsPayload,
              recordsLimit(specByName.get(frame.topic)),
            )
          : frame.payload;
      topics[frame.topic] = {
        payload,
        cursor: frame.cursor || existing.cursor,
        unavailable: null,
        snapshotAt: frame.type === "snapshot" ? at : existing.snapshotAt,
        receivedAt: at,
      };
    }
    connected = true;
    lastMessageAt = at;
    lastFrameAt = at;
    attempts = 0;
    disconnectedSince = null;
    nextRetryAt = null;
    lastCursor = frame.cursor || lastCursor;
    emit();
  };

  const tick = () => {
    if (disposed) return;
    renderNow = clock();
    const at = renderNow;
    if (connected && lastMessageAt !== null && at - lastMessageAt > timing.heartbeatTimeoutMs) {
      scheduleRetry("心跳超时，实时通道可能已失效。");
      return;
    }
    emit();
  };

  // Self-correcting: sleep to the next wall-clock boundary instead of drifting
  // with a free-running interval, so a fresh tab and a long-lived tab step
  // their timing fields on the same 500ms grid.
  const scheduleTick = () => {
    if (disposed) return;
    const interval = Math.max(1, timing.tickMs);
    const at = clock();
    const remainder = at % interval;
    const delay = remainder === 0 ? interval : interval - remainder;
    tickTimer = setTimeout(
      () => {
        tickTimer = null;
        tick();
        scheduleTick();
      },
      Math.max(1, delay),
    );
  };

  return {
    getState: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    start() {
      if (started) return;
      // React StrictMode probes effects with a cleanup + re-run; the provider
      // reuses the same engine instance, so dispose followed by start must
      // reconnect instead of staying permanently disposed.
      disposed = false;
      started = true;
      renderNow = clock();
      startedAt = renderNow;
      connect();
      scheduleTick();
    },
    setTopics(next) {
      if (topicsKey(next) === topicsKey(specs)) return;
      specs = [...next];
      specByName = new Map(specs.map((spec) => [spec.name, spec]));
      const previous = topics;
      topics = {};
      for (const spec of specs) {
        const existing = previous[spec.name];
        // Keep the last payload visible while the new subscription fetches.
        // Without it a parameter change (limit, range) blanks the region and a
        // scrolled list snaps back to the top before the replacement arrives.
        topics[spec.name] = existing ? { ...existing, unavailable: null } : initialTopic();
      }
      lastFrameAt = null;
      attempts = 0;
      disconnectedSince = null;
      nextRetryAt = null;
      disconnectReason = null;
      if (!started) return;
      clearRetry();
      closeHandle();
      connect();
    },
    reconnect() {
      clearRetry();
      closeHandle();
      attempts = 0;
      nextRetryAt = null;
      disconnectedSince = null;
      disconnectReason = null;
      stopped = false;
      unauthorized = false;
      connect();
    },
    retryTopic(topic) {
      if (!isLiveTopicName(topic)) return;
      const current = topics[topic];
      if (current) {
        topics[topic] = { ...current, unavailable: null };
      }
      // The channel is a single SSE connection, so retrying one topic reopens
      // the subscription; other regions keep their last payload meanwhile.
      this.reconnect();
    },
    dispose() {
      disposed = true;
      started = false;
      clearRetry();
      if (tickTimer !== null) {
        clearTimeout(tickTimer);
        tickTimer = null;
      }
      closeHandle();
      listeners.clear();
    },
    topicSpec(topic) {
      return specByName.get(topic);
    },
  };
}
