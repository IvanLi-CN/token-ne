import type { LiveFrame } from "./contract";
import { encodeTopics } from "./contract";
import type { LiveStreamError, LiveStreamOptions } from "./transport";

export interface LiveStreamState {
  closed: boolean;
}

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

function parseSseBlock(block: string): { data: string[]; comment: boolean } {
  const data: string[] = [];
  let comment = false;
  for (const line of block.split("\n")) {
    if (line.startsWith(":")) comment = true;
    else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
  }
  return { data, comment };
}

function handleSseBlock(block: string, options: LiveStreamOptions): void {
  const { data, comment } = parseSseBlock(block);
  if (comment && data.length === 0) options.onHeartbeat?.();
  if (data.length === 0) return;
  const frame = parseFrame(data.join("\n"));
  if (frame) options.onFrame(frame);
}

function drainSseBlocks(buffer: string, options: LiveStreamOptions): string {
  let boundary = buffer.indexOf("\n\n");
  while (boundary >= 0) {
    handleSseBlock(buffer.slice(0, boundary), options);
    buffer = buffer.slice(boundary + 2);
    boundary = buffer.indexOf("\n\n");
  }
  return buffer;
}

async function pumpFrames(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  options: LiveStreamOptions,
): Promise<void> {
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
    buffer = drainSseBlocks(buffer, options);
  }
}

function streamFailure(error: unknown, fallback: string): LiveStreamError {
  return {
    message: error instanceof Error ? error.message : fallback,
    retryable: true,
  };
}

function responseFailure(response: Response): LiveStreamError | undefined {
  if (response.status === 401 || response.status === 403) {
    return {
      message: "管理员会话已失效，请重新登录。",
      status: response.status,
      retryable: false,
    };
  }
  if (response.ok && response.body) return undefined;
  return {
    message: `实时通道返回 ${response.status}。`,
    status: response.status,
    retryable: response.status >= 500 || response.status === 429,
  };
}

async function openResponse(
  options: LiveStreamOptions,
  signal: AbortSignal,
  fail: (error: LiveStreamError) => void,
): Promise<Response | undefined> {
  const params = new URLSearchParams({ topics: encodeTopics(options.topics) });
  if (options.resume) params.set("resume", options.resume);
  let response: Response;
  try {
    response = await fetch(`/api/events?${params}`, {
      headers: { Accept: "text/event-stream" },
      credentials: "same-origin",
      signal,
    });
  } catch (error) {
    fail(streamFailure(error, "实时连接失败。"));
    return undefined;
  }
  const failure = responseFailure(response);
  if (failure) {
    fail(failure);
    return undefined;
  }
  return response;
}

export async function runLiveStream(
  options: LiveStreamOptions,
  signal: AbortSignal,
  state: LiveStreamState,
  fail: (error: LiveStreamError) => void,
): Promise<void> {
  const response = await openResponse(options, signal, fail);
  if (!response?.body) return;
  options.onOpen?.();
  const reader = response.body.getReader();
  try {
    await pumpFrames(reader, options);
    if (state.closed) return;
    state.closed = true;
    options.onClose?.();
  } catch (error) {
    if (state.closed) return;
    fail(streamFailure(error, "实时通道中断。"));
  }
}
