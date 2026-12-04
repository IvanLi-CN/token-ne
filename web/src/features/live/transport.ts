import type { LiveFrame, LiveTopicSpec } from "./contract";
import { type LiveStreamState, runLiveStream } from "./transport-stream";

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

/**
 * Single authenticated `GET /api/events` stream. Reading the body ourselves
 * (rather than `EventSource`) exposes comments (heartbeats), HTTP status (401
 * stops reconnects) and abort, and keeps the demo factory independent.
 */
export const fetchLiveStream: OpenLiveStream = (options) => {
  const controller = new AbortController();
  const state: LiveStreamState = { closed: false };
  const fail = (error: LiveStreamError) => {
    if (state.closed) return;
    state.closed = true;
    controller.abort();
    options.onError(error);
  };
  void runLiveStream(options, controller.signal, state, fail);
  return {
    close() {
      state.closed = true;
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
