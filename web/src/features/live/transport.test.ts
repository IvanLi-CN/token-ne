// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LiveFrame } from "./contract";
import { fetchLiveStream } from "./transport";

function sseResponse(chunks: string[], status = 200) {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    }),
    { status, headers: { "Content-Type": "text/event-stream" } },
  );
}

const topics = [{ name: "live.summary" as const, params: { range: "today" } }];

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("fetch live transport", () => {
  it("parses snapshot and live frames, exposes heartbeats and sends base64url topics", async () => {
    const body = [
      ": heartbeat\n\n",
      'data: {"type":"snapshot","topic":"live.summary","cursor":"c1","payload":{"totals":{"requests":1}}}\n\n',
      'data: {"type":"live","topic":"live.summary",\n',
      'data: "cursor":"c2","payload":{"totals":{"requests":2}}}\n\n',
    ];
    const fetchMock = vi.fn(async (_input: RequestInfo | URL) => sseResponse(body));
    vi.stubGlobal("fetch", fetchMock);
    const frames: LiveFrame[] = [];
    let heartbeats = 0;
    fetchLiveStream({
      topics,
      onFrame: (frame) => frames.push(frame),
      onHeartbeat: () => {
        heartbeats += 1;
      },
      onError: () => {},
    });
    await vi.waitFor(() => expect(frames).toHaveLength(2));
    expect(heartbeats).toBe(1);
    expect(frames[0].type).toBe("snapshot");
    expect(frames[1].cursor).toBe("c2");
    const url = new URL(String(fetchMock.mock.calls[0][0]), "https://token-ne.invalid");
    const encoded = url.searchParams.get("topics") ?? "";
    const decoded = JSON.parse(
      atob(
        encoded
          .replace(/-/g, "+")
          .replace(/_/g, "/")
          .padEnd(Math.ceil(encoded.length / 4) * 4, "="),
      ),
    );
    expect(decoded).toEqual([{ name: "live.summary", params: { range: "today" } }]);
  });

  it("reports a non-retryable 401 so the page stops reconnecting", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => sseResponse([], 401)),
    );
    const errors: Array<{ status?: number; retryable: boolean }> = [];
    fetchLiveStream({
      topics,
      resume: "c9",
      onFrame: () => {},
      onError: (error) => errors.push(error),
    });
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(errors[0].status).toBe(401);
    expect(errors[0].retryable).toBe(false);
  });
});
