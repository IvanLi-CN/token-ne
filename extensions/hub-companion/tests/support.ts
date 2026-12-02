import type { HttpRequest, HttpResponse, HttpTransport } from "../src/core/ports";

export function jsonResponse(status: number, body: unknown): HttpResponse {
  return { status, headers: { "content-type": "application/json" }, text: JSON.stringify(body) };
}

export function textResponse(status: number, text: string): HttpResponse {
  return { status, headers: {}, text };
}

export interface Recording {
  requests: HttpRequest[];
  transport: HttpTransport;
}

export function recordingTransport(
  handler: (request: HttpRequest, index: number) => HttpResponse | Promise<HttpResponse>,
): Recording {
  const requests: HttpRequest[] = [];
  const transport: HttpTransport = async (request) => {
    requests.push(request);
    return handler(request, requests.length - 1);
  };
  return { requests, transport };
}

export function graphqlRequest(request: HttpRequest): {
  query: string;
  variables: Record<string, unknown>;
} {
  const parsed = JSON.parse(request.body ?? "{}") as {
    query?: unknown;
    variables?: unknown;
  };
  return {
    query: typeof parsed.query === "string" ? parsed.query : "",
    variables:
      typeof parsed.variables === "object" && parsed.variables !== null
        ? (parsed.variables as Record<string, unknown>)
        : {},
  };
}

export function bodyRecord(request: HttpRequest): Record<string, unknown> {
  const parsed = JSON.parse(request.body ?? "{}") as unknown;
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};
}
