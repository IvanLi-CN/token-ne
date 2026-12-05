import { fixtureId } from "./fixture-kit";
import { asNumber, json, notFound, type Route, rangeParams } from "./transport-http";
import {
  breakdown,
  type DemoInterval,
  requestDetail,
  sources,
  summarize,
  timeseries,
} from "./usage";

export const usageRoutes: Route[] = [
  {
    method: "GET",
    pattern: /^\/overview$/,
    handler: (state, call) => {
      const { from, to } = rangeParams(call.url);
      return json(summarize(state.requests, from, to, call.url.searchParams.get("source")));
    },
  },
  {
    method: "GET",
    pattern: /^\/usage\/timeseries$/,
    handler: (state, call) => {
      const { from, to } = rangeParams(call.url);
      const interval = (call.url.searchParams.get("interval") ?? "1h") as DemoInterval;
      const source = call.url.searchParams.get("source");
      return json({ data: timeseries(state.requests, from, to, interval, source) });
    },
  },
  {
    method: "GET",
    pattern: /^\/usage\/breakdown$/,
    handler: (state, call) => {
      const { from, to } = rangeParams(call.url);
      const requested = call.url.searchParams.get("group_by");
      const group = requested === "upstream" || requested === "source" ? requested : "model";
      const source = call.url.searchParams.get("source");
      return json({ data: breakdown(state.requests, from, to, group, source) });
    },
  },
  {
    method: "GET",
    pattern: /^\/usage\/sources$/,
    handler: (state) => json({ data: sources(state.requests) }),
  },
  {
    method: "GET",
    pattern: /^\/requests$/,
    handler: (state, call) => {
      const { from, to } = rangeParams(call.url);
      const models = call.url.searchParams.getAll("model");
      const upstreams = call.url.searchParams.getAll("upstream");
      const statuses = call.url.searchParams.getAll("status").map((value) => Number(value));
      const limit = asNumber(call.url.searchParams.get("limit")) ?? 50;
      const cursor = call.url.searchParams.get("cursor");
      const offset = asNumber(cursor?.match(/-(\d+)$/)?.[1] ?? null) ?? 0;
      const start = Date.parse(from);
      const end = Date.parse(to);
      const filtered = state.requests.filter((row) => {
        const at = Date.parse(row.occurred_at);
        return (
          (Number.isNaN(start) || at >= start) &&
          (Number.isNaN(end) || at <= end) &&
          (models.length === 0 || models.includes(row.requested_model ?? "")) &&
          (upstreams.length === 0 ||
            (row.upstream_id != null && upstreams.includes(row.upstream_id))) &&
          (statuses.length === 0 || (row.http_status != null && statuses.includes(row.http_status)))
        );
      });
      const page = filtered.slice(offset, offset + limit);
      const next = offset + limit < filtered.length ? fixtureId("cursor", offset + limit) : null;
      return json({ data: page, next_cursor: next });
    },
  },
  {
    method: "GET",
    pattern: /^\/requests\/([^/]+)$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[2]);
      const row = state.requests.find((item) => item.request_id === id);
      return row ? json(requestDetail(row)) : notFound("请求记录");
    },
  },
  {
    method: "GET",
    pattern: /^\/prices$/,
    handler: () => json({ data: [] }),
  },
  {
    method: "GET",
    pattern: /^\/price-sources$/,
    handler: () =>
      json({ data: [{ id: "builtin", name: "内置价目表", enabled: true, last_synced_at: null }] }),
  },
  {
    method: "GET",
    pattern: /^\/price-sources\/builtin\/models$/,
    handler: () =>
      json({ source_id: "builtin", fetched_at: new Date().toISOString(), vendors: [], data: [] }),
  },
  {
    method: "GET",
    pattern: /^\/model-routes$/,
    handler: () => json({ data: [] }),
  },
];
