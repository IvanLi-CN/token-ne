import type { AdminError } from "../../lib/api";
import type { DemoState } from "./state-types";

const requestId = "demo-scene-request";

export function failure(
  status: number,
  code: string,
  message: string,
  details: AdminError["error"]["details"] = [],
) {
  return Response.json(
    { error: { code, message, request_id: requestId, details } },
    { status, headers: { "Content-Type": "application/json" } },
  );
}

export function unmapped(path: string, method: string) {
  return failure(
    404,
    "demo_unmapped_endpoint",
    `demo 未模拟 ${method} /api${path}；该路径不会回落到真实网络。`,
  );
}

export function notFound(what: string) {
  return failure(404, "not_found", `${what}不存在。`);
}

export interface Invocation {
  method: string;
  path: string;
  url: URL;
  body: unknown;
}

export type Handler = (
  state: DemoState,
  call: Invocation,
) => Response | { response: Response; label: string };

export interface Route {
  method: string;
  pattern: RegExp;
  handler: Handler;
  /** Simulated network latency for the demo inspector. */
  delayMs?: number;
}

export function json(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

export function asNumber(value: string | null): number | undefined {
  if (value === null || value === "") return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function rangeParams(url: URL) {
  return {
    from: url.searchParams.get("from") ?? "",
    to: url.searchParams.get("to") ?? "",
  };
}

export function parseBody(init: RequestInit | undefined): unknown {
  if (typeof init?.body !== "string") return undefined;
  try {
    return JSON.parse(init.body);
  } catch {
    return undefined;
  }
}

/** Bodies are parsed JSON, not typed input; read one string without trusting a shape. */
export function bodyString(body: unknown, key: string): string {
  if (!body || typeof body !== "object") return "";
  const value = Reflect.get(body, key);
  return typeof value === "string" ? value : "";
}
