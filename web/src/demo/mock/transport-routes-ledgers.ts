import type { Ledger } from "../../lib/api";
import {
  createLedger,
  type LedgerTimelineDraft,
  ledgerTimelineKey,
  ledgerView,
  publishLedgerTimeline,
  removeMapping,
  upsertMapping,
} from "./ledgers";
import type { DemoState } from "./state-types";
import { bodyString, failure, type Invocation, json, notFound, type Route } from "./transport-http";

function ledgerParam(path: string): string {
  return decodeURIComponent(path.split("/")[2]);
}

function findLedger(state: DemoState, id: string): Ledger | undefined {
  return state.priceLedgers.find((ledger) => ledger.ledger_id === id);
}

/** An omitted or blank `upstream_id` selects the global scope. */
function scopeUpstream(call: Invocation): string | null {
  const raw = call.url.searchParams.get("upstream_id");
  return raw ? raw : null;
}

function archiveLedger(state: DemoState, ledger: Ledger, reason: string) {
  if (ledger.archived_at) {
    return { response: new Response(null, { status: 204 }), label: `归档价格台账 ${ledger.name}` };
  }
  const blockers = state.models.filter(
    (model) => model.price_ledger_id === ledger.ledger_id,
  ).length;
  if (blockers > 0) {
    return failure(409, "price_ledger_blocked", "the ledger still has unarchived bound models", [
      { path: "reason", reason: "unbind every unarchived model first" },
    ]);
  }
  const now = new Date().toISOString();
  ledger.archived_at = now;
  ledger.archived_by = state.admin.username;
  ledger.archive_reason = reason || null;
  ledger.updated_at = now;
  return { response: new Response(null, { status: 204 }), label: `归档价格台账 ${ledger.name}` };
}

function restoreLedger(state: DemoState, ledger: Ledger) {
  if (ledger.archived_at) {
    const taken = state.priceLedgers.some(
      (row) => row.ledger_id !== ledger.ledger_id && !row.archived_at && row.name === ledger.name,
    );
    if (taken) {
      return failure(409, "ledger_name_taken", "an unarchived ledger already uses that name", [
        { path: "name", reason: "already in use" },
      ]);
    }
    ledger.archived_at = null;
    ledger.archived_by = null;
    ledger.archive_reason = null;
    ledger.updated_at = new Date().toISOString();
  }
  return {
    response: json(ledgerView(state, ledger)),
    label: `恢复价格台账 ${ledger.name}`,
  };
}

function setLocked(state: DemoState, ledger: Ledger, locked: boolean) {
  if (!ledger.archived_at) {
    ledger.locked = locked;
    ledger.updated_at = new Date().toISOString();
  }
  return {
    response: json(ledgerView(state, ledger)),
    label: `${locked ? "锁定" : "解锁"}价格台账 ${ledger.name}`,
  };
}

export const ledgerRoutes: Route[] = [
  {
    method: "GET",
    pattern: /^\/price-ledgers$/,
    handler: (state, call) => {
      const includeArchived = call.url.searchParams.get("state") === "all";
      return json({
        data: state.priceLedgers
          .filter((ledger) => includeArchived || !ledger.archived_at)
          .map((ledger) => ledgerView(state, ledger)),
      });
    },
  },
  {
    method: "POST",
    pattern: /^\/price-ledgers$/,
    handler: (state, call) => {
      const body = call.body as { name?: unknown; bind_model_id?: unknown } | undefined;
      const name = typeof body?.name === "string" ? body.name.trim() : "";
      if (!name || name.length > 256) {
        return failure(422, "validation_failed", "invalid ledger name", [
          { path: "name", reason: "must contain 1 to 256 characters" },
        ]);
      }
      if (state.priceLedgers.some((ledger) => !ledger.archived_at && ledger.name === name)) {
        return failure(409, "ledger_name_taken", "an unarchived ledger already uses that name", [
          { path: "name", reason: "already in use" },
        ]);
      }
      const bindModelId =
        typeof body?.bind_model_id === "string" && body.bind_model_id !== ""
          ? body.bind_model_id
          : undefined;
      if (bindModelId && !state.models.some((model) => model.model_id === bindModelId)) {
        return notFound("模型");
      }
      const ledger = createLedger(state, name, bindModelId);
      return {
        response: json(ledger, 201),
        label: `创建价格台账 ${ledger.name}`,
      };
    },
  },
  {
    method: "GET",
    pattern: /^\/price-ledgers\/([^/]+)$/,
    handler: (state, call) => {
      const ledger = findLedger(state, ledgerParam(call.path));
      if (!ledger) return notFound("价格台账");
      return json({
        ledger: ledgerView(state, ledger),
        scopes: state.ledgerScopes[ledger.ledger_id] ?? [],
      });
    },
  },
  {
    method: "PATCH",
    pattern: /^\/price-ledgers\/([^/]+)$/,
    handler: (state, call) => {
      const ledger = findLedger(state, ledgerParam(call.path));
      if (!ledger) return notFound("价格台账");
      if (ledger.archived_at) {
        return failure(409, "price_ledger_archived", "the ledger is archived");
      }
      const name = bodyString(call.body, "name").trim();
      if (!name || name.length > 256) {
        return failure(422, "validation_failed", "invalid ledger name", [
          { path: "name", reason: "must contain 1 to 256 characters" },
        ]);
      }
      const taken = state.priceLedgers.some(
        (row) => row.ledger_id !== ledger.ledger_id && !row.archived_at && row.name === name,
      );
      if (taken) {
        return failure(409, "ledger_name_taken", "an unarchived ledger already uses that name", [
          { path: "name", reason: "already in use" },
        ]);
      }
      ledger.name = name;
      ledger.updated_at = new Date().toISOString();
      return {
        response: json(ledgerView(state, ledger)),
        label: `重命名价格台账 ${ledger.name}`,
      };
    },
  },
  {
    method: "DELETE",
    pattern: /^\/price-ledgers\/([^/]+)$/,
    handler: (state, call) => {
      const ledger = findLedger(state, ledgerParam(call.path));
      if (!ledger) return notFound("价格台账");
      return archiveLedger(state, ledger, bodyString(call.body, "reason"));
    },
  },
  {
    method: "POST",
    pattern: /^\/price-ledgers\/([^/]+)\/(archive|restore|lock|unlock)$/,
    handler: (state, call) => {
      const ledger = findLedger(state, ledgerParam(call.path));
      if (!ledger) return notFound("价格台账");
      switch (call.path.split("/")[3]) {
        case "archive":
          return archiveLedger(state, ledger, bodyString(call.body, "reason"));
        case "restore":
          return restoreLedger(state, ledger);
        case "lock":
          return setLocked(state, ledger, true);
        default:
          return setLocked(state, ledger, false);
      }
    },
  },
  {
    method: "GET",
    pattern: /^\/price-ledgers\/([^/]+)\/source-mapping$/,
    handler: (state, call) => {
      const ledger = findLedger(state, ledgerParam(call.path));
      if (!ledger) return notFound("价格台账");
      return json({ data: state.ledgerMappings[ledger.ledger_id] ?? [] });
    },
  },
  {
    method: "PUT",
    pattern: /^\/price-ledgers\/([^/]+)\/source-mapping$/,
    handler: (state, call) => {
      const ledger = findLedger(state, ledgerParam(call.path));
      if (!ledger) return notFound("价格台账");
      const sourceId = bodyString(call.body, "source_id").trim();
      const sourceModelId = bodyString(call.body, "source_model_id").trim();
      if (!sourceId || !sourceModelId) {
        return failure(422, "validation_failed", "invalid source mapping", [
          { path: "source_id", reason: "source_id and source_model_id are required" },
        ]);
      }
      upsertMapping(state, ledger.ledger_id, scopeUpstream(call), sourceId, sourceModelId);
      return {
        response: json({ data: state.ledgerMappings[ledger.ledger_id] ?? [] }),
        label: `设置价格源映射 ${sourceModelId}`,
      };
    },
  },
  {
    method: "DELETE",
    pattern: /^\/price-ledgers\/([^/]+)\/source-mapping$/,
    handler: (state, call) => {
      const ledger = findLedger(state, ledgerParam(call.path));
      if (!ledger) return notFound("价格台账");
      removeMapping(state, ledger.ledger_id, scopeUpstream(call));
      return {
        response: new Response(null, { status: 204 }),
        label: `删除价格源映射 ${ledger.name}`,
      };
    },
  },
  {
    method: "GET",
    pattern: /^\/price-ledgers\/([^/]+)\/timeline$/,
    handler: (state, call) => {
      const ledger = findLedger(state, ledgerParam(call.path));
      if (!ledger) return notFound("价格台账");
      const timeline =
        state.ledgerTimelines[ledgerTimelineKey(ledger.ledger_id, scopeUpstream(call))];
      return timeline ? json(timeline) : notFound("价格时间轴");
    },
  },
  {
    method: "PUT",
    pattern: /^\/price-ledgers\/([^/]+)\/timeline$/,
    handler: (state, call) => {
      const ledger = findLedger(state, ledgerParam(call.path));
      if (!ledger) return notFound("价格台账");
      const result = publishLedgerTimeline(
        state,
        ledger,
        scopeUpstream(call),
        (call.body ?? {}) as LedgerTimelineDraft,
      );
      if (!result.ok) return failure(result.status, result.code, result.message);
      return {
        response: json(result.timeline),
        label: `发布价格台账时间轴 ${ledger.name}`,
      };
    },
  },
];
