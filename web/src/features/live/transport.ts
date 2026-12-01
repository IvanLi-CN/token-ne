import type { LiveFrame, LiveTopicSpec } from "./contract";
import { encodeTopics } from "./contract";

/**
 * The live channel is injectable because the demo runtime cannot intercept
 * `EventSource` (and a fetch-based SSE mock would need a streaming
 * `Response`). Production uses one authenticated fetch stream; the demo and
 * tests replace the factory through `setLiveTransport`.
 */
export interface LiveStreamError {
  message: string;
  status?: number;
  retryable: boolean;
}

export interface LiveStreamOptions {
  topics: readonly LiveTopicSpec[];
  resume?: string | null;
  onOpen?: () => void;
  onFrame: (frame: LiveFrame) => void;
  /** Server comments (`:`) keep the connection observable even without frames. */
  onHeartbeat?: () => void;
  onError: (error: LiveStreamError) => void;
  /** The stream ended without an error, e.g. the server restarted. */
  onClose?: () => void;
}

export interface LiveStreamHandle {
  close(): void;
}

export type OpenLiveStream = (options: LiveStreamOptions) => LiveStreamHandle;

function parseFrame(raw: string): LiveFrame | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!value || typeof value !== "object") return undefined;
  if (!("type" in value) || !("topic" in value) || !("cursor" in value) || !("payload" in value))
    return undefined;
  const { type, topic, cursor, payload } = value;
  if (type !== "snapshot" && type !== "replay" && type !== "live" && type !== "unavailable")
    return undefined;
  if (typeof topic !== "string" || typeof cursor !== "string") return undefined;
  const errorCode =
    "error_code" in value && typeof value.error_code === "string" ? value.error_code : undefined;
  const message =
    "message" in value && typeof value.message === "string" ? value.message : undefined;
  return {
    type,
    topic,
    cursor,
    payload,
    ...(errorCode === undefined ? {} : { error_code: errorCode }),
    ...(message === undefined ? {} : { message }),
  };
}

/**
 * Single authenticated `GET /api/events` stream. Reading the body ourselves
 * (rather than `EventSource`) exposes comments (heartbeats), HTTP status (401
 * stops reconnects) and abort, and keeps the demo factory independent.
 */
export const fetchLiveStream: OpenLiveStream = (options) => {
  const controller = new AbortController();
  let closed = false;
  const fail = (error: LiveStreamError) => {
    if (closed) return;
    closed = true;
    controller.abort();
    options.onError(error);
  };
  void (async () => {
    const params = new URLSearchParams({ topics: encodeTopics(options.topics) });
    if (options.resume) params.set("resume", options.resume);
    let response: Response;
    try {
      response = await fetch(`/api/events?${params}`, {
        headers: { Accept: "text/event-stream" },
        credentials: "same-origin",
        signal: controller.signal,
      });
    } catch (error) {
      if (!closed)
        fail({
          message: error instanceof Error ? error.message : "实时连接失败。",
          retryable: true,
        });
      return;
    }
    if (response.status === 401 || response.status === 403) {
      fail({
        message: "管理员会话已失效，请重新登录。",
        status: response.status,
        retryable: false,
      });
      return;
    }
    if (!response.ok || !response.body) {
      fail({
        message: `实时通道返回 ${response.status}。`,
        status: response.status,
        retryable: response.status >= 500 || response.status === 429,
      });
      return;
    }
    options.onOpen?.();
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
        let boundary = buffer.indexOf("\n\n");
        while (boundary >= 0) {
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const lines = block.split("\n");
          const data: string[] = [];
          let comment = false;
          for (const line of lines) {
            if (line.startsWith(":")) comment = true;
            else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
          }
          if (comment && data.length === 0) options.onHeartbeat?.();
          if (data.length > 0) {
            const frame = parseFrame(data.join("\n"));
            if (frame) options.onFrame(frame);
          }
          boundary = buffer.indexOf("\n\n");
        }
      }
      if (!closed) {
        closed = true;
        options.onClose?.();
      }
    } catch (error) {
      if (closed) return;
      fail({
        message: error instanceof Error ? error.message : "实时通道中断。",
        retryable: true,
      });
    }
  })();
  return {
    close() {
      closed = true;
      controller.abort();
    },
  };
};

let current: OpenLiveStream = fetchLiveStream;

/** Demo/tests install their factory before the page mounts. */
export function setLiveTransport(next: OpenLiveStream): void {
  current = next;
}

export function resetLiveTransport(): void {
  current = fetchLiveStream;
}

export function openLiveStream(options: LiveStreamOptions): LiveStreamHandle {
  return current(options);
}
