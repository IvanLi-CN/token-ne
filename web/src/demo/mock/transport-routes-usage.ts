import type { ModelAttributionCorrection } from "../../features/requests/api";
import type { RecalcBatch } from "../../lib/api";
import { fixtureId } from "./fixture-kit";
import type { DemoState } from "./state-types";
import {
  asNumber,
  bodyString,
  failure,
  json,
  notFound,
  type Route,
  rangeParams,
} from "./transport-http";
import {
  breakdown,
  type DemoInterval,
  requestDetail,
  sources,
  summarize,
  timeseries,
} from "./usage";

function createCorrectionRecalc(state: DemoState, models: string[]): string {
  const now = new Date().toISOString();
  const id = fixtureId("recalc", state.recalcBatches.length + 1);
  const batch: RecalcBatch = {
    id,
    origin: "correction",
    actor: "demo",
    requested_models: models,
    all_models: false,
    from_at: null,
    to_at: null,
    force: false,
    status: "queued",
    created_at: now,
    updated_at: now,
    jobs: models.map((model, index) => ({
      id: `${id}-job-${index + 1}`,
      batch_id: id,
      model_id: model,
      force: false,
      target_version: 1,
      status: "queued" as const,
      scanned: 0,
      updated: 0,
      skipped: 0,
      unknown: 0,
    })),
  };
  state.recalcBatches = [batch, ...state.recalcBatches];
  return id;
}

function bodyStrings(body: unknown, key: string): string[] {
  if (!body || typeof body !== "object") return [];
  const value = Reflect.get(body, key);
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function correctionSummary(batch: ModelAttributionCorrection) {
  const summary = { ...batch };
  delete summary.items;
  return summary;
}

export const usageRoutes: Route[] = [
  {
    method: "GET",
    pattern: /^\/usage\/model-attribution-corrections$/,
    handler: (state) => json({ data: state.corrections.map(correctionSummary), next_cursor: null }),
  },
  {
    method: "POST",
    pattern: /^\/usage\/model-attribution-corrections\/preview$/,
    handler: (state, call) => {
      const ids = bodyStrings(call.body, "event_ids");
      const modelID = bodyString(call.body, "model_id");
      const target = state.models.find((model) => model.model_id === modelID);
      if (!target)
        return failure(422, "validation_failed", "目标模型不存在。", [
          { path: "model_id", reason: "model does not exist" },
        ]);
      const rows = state.requests.filter(
        (row) => row.source === "gateway" && ids.includes(row.event_id),
      );
      const noOp = rows.filter((row) => row.resolved_model === modelID).length;
      return json({
        selected: rows.length,
        updated: rows.length - noOp,
        no_op: noOp,
        unknown_cost: 0,
        target_model: { model_id: target.model_id, enabled: target.enabled },
      });
    },
  },
  {
    method: "POST",
    pattern: /^\/usage\/model-attribution-corrections$/,
    handler: (state, call) => {
      const ids = bodyStrings(call.body, "event_ids");
      const modelID = bodyString(call.body, "model_id");
      const reason = bodyString(call.body, "reason").trim();
      const target = state.models.find((model) => model.model_id === modelID);
      if (!target)
        return failure(422, "validation_failed", "目标模型不存在。", [
          { path: "model_id", reason: "model does not exist" },
        ]);
      if (!reason)
        return failure(422, "validation_failed", "更正原因不能为空。", [
          { path: "reason", reason: "required" },
        ]);
      const rows = state.requests.filter(
        (row) => row.source === "gateway" && ids.includes(row.event_id),
      );
      const items = rows
        .filter((row) => row.resolved_model !== modelID)
        .map((row) => {
          const cost = row.cost_usd == null ? null : String(row.cost_usd);
          return {
            event_id: row.event_id,
            old_model: row.resolved_model ?? null,
            new_model: modelID,
            old_cost: cost,
            old_revision_id: null,
            new_cost: null,
            new_revision_id: null,
          };
        });
      if (items.length === 0)
        return failure(422, "validation_failed", "所选记录都已使用目标模型。", [
          { path: "event_ids", reason: "no event would change" },
        ]);
      for (const row of rows) row.resolved_model = modelID;
      const recalcBatchID = createCorrectionRecalc(state, [modelID]);
      const batch: ModelAttributionCorrection = {
        id: fixtureId("correction", state.corrections.length + 1),
        actor: "demo",
        reason,
        target_model: modelID,
        status: "applied",
        event_count: items.length,
        recalc_batch_id: recalcBatchID,
        items,
        created_at: new Date().toISOString(),
      };
      state.corrections.unshift(batch);
      return {
        response: json(
          {
            batch_id: batch.id,
            status: batch.status,
            selected: rows.length,
            updated: items.length,
            no_op: rows.length - items.length,
            unknown_cost: 0,
            target_model: modelID,
            recalc_batch_id: recalcBatchID,
          },
          201,
        ),
        label: `更正 ${items.length} 条模型归属`,
      };
    },
  },
  {
    method: "GET",
    pattern: /^\/usage\/model-attribution-corrections\/([^/]+)$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[3]);
      const batch = state.corrections.find((row) => row.id === id);
      return batch ? json(batch) : notFound("更正批次");
    },
  },
  {
    method: "POST",
    pattern: /^\/usage\/model-attribution-corrections\/([^/]+)\/undo$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[3]);
      const batch = state.corrections.find((row) => row.id === id);
      if (!batch) return notFound("更正批次");
      if (batch.status === "undone")
        return failure(409, "correction_already_undone", "该更正已撤销。");
      const restoredModels = new Set<string>();
      for (const item of batch.items ?? []) {
        const row = state.requests.find((request) => request.event_id === item.event_id);
        if (!row) return failure(409, "event_pruned", "事件已被用量保留策略清理。");
        row.resolved_model = item.old_model ?? null;
        const restored = item.old_model ?? row.requested_model;
        if (restored) restoredModels.add(restored);
      }
      const recalcBatchID = createCorrectionRecalc(state, [...restoredModels]);
      batch.status = "undone";
      batch.recalc_batch_id = recalcBatchID;
      batch.undone_at = new Date().toISOString();
      batch.undone_by = "demo";
      return {
        response: json({
          batch_id: batch.id,
          status: batch.status,
          event_count: batch.event_count,
          target_model: batch.target_model,
          recalc_batch_id: recalcBatchID,
          undone_at: batch.undone_at,
          undone_by: batch.undone_by,
        }),
        label: `撤销更正 ${batch.id}`,
      };
    },
  },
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
