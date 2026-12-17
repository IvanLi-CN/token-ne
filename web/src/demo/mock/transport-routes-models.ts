import type { EgressProxyInput } from "../../features/upstreams/api";
import { presetFor } from "../scenes";
import { bindModelToLedger } from "./ledgers";
import {
  archiveUpstream,
  createEgressProxy,
  createModel,
  createUpstream,
  egressReferences,
  purgeUpstream,
  removeEgressProxy,
  removeModel,
  restoreUpstream,
  testEgressProxy,
  updateEgressProxy,
  updateModel,
  updateUpstream,
} from "./mutations";
import { setBindingTier } from "./mutations-upstream-tier";
import { commitProxyImport, previewProxyImport } from "./proxy-imports";
import { bodyString, failure, json, notFound, type Route } from "./transport-http";
import { demoProviderCatalog } from "./upstream-providers";

const BINDING_TIERS: Record<string, true> = {
  primary: true,
  standard: true,
  last_resort: true,
  blocked: true,
  disabled: true,
};

function validTier(value: unknown): value is string | null {
  return value === null || (typeof value === "string" && BINDING_TIERS[value] === true);
}

export const modelRoutes: Route[] = [
  {
    method: "GET",
    pattern: /^\/upstream-providers$/,
    handler: () => json({ version: 2, data: demoProviderCatalog }),
  },
  {
    method: "GET",
    pattern: /^\/models$/,
    handler: (state) => json({ data: state.models }),
  },
  {
    method: "POST",
    pattern: /^\/models$/,
    handler: (state, call) => {
      const body = call.body as Parameters<typeof createModel>[1];
      if (state.models.some((model) => model.model_id === body.model_id))
        return failure(409, "model_exists", `模型 ${body.model_id} 已存在。`);
      return { response: json(createModel(state, body), 201), label: `创建模型 ${body.model_id}` };
    },
  },
  {
    method: "GET",
    pattern: /^\/models\/([^/]+)$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[2]);
      const model = state.models.find((row) => row.model_id === id);
      return model ? json(model) : notFound("模型");
    },
  },
  {
    method: "PUT",
    pattern: /^\/models\/([^/]+)$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[2]);
      const body = call.body as
        | (Parameters<typeof updateModel>[2] & { price_ledger_id?: string })
        | undefined;
      if (!body || typeof body !== "object") {
        return failure(400, "malformed_request", "invalid field type");
      }
      const ledgerId = body?.price_ledger_id;
      if (ledgerId !== undefined) {
        if (ledgerId === "") {
          return failure(422, "validation_failed", "invalid ledger", [
            { path: "price_ledger_id", reason: "must be a ledger id" },
          ]);
        }
        const ledger = state.priceLedgers.find((row) => row.ledger_id === ledgerId);
        if (!ledger) return notFound("价格台账");
        if (ledger.archived_at) {
          return failure(409, "price_ledger_archived", "the ledger is archived");
        }
      }
      const updated = updateModel(state, id, body);
      if (!updated) return notFound("模型");
      if (ledgerId !== undefined) bindModelToLedger(state, id, ledgerId);
      const bound = state.models.find((model) => model.model_id === id) ?? updated;
      return { response: json(bound), label: `更新模型 ${id}` };
    },
  },
  {
    method: "DELETE",
    pattern: /^\/models\/([^/]+)$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[2]);
      return removeModel(state, id)
        ? { response: new Response(null, { status: 204 }), label: `删除模型 ${id}` }
        : notFound("模型");
    },
  },
  {
    method: "GET",
    pattern: /^\/upstreams$/,
    handler: (state, call) => {
      switch (call.url.searchParams.get("state")) {
        case "archived":
          return json({ data: state.archivedUpstreams });
        case "all":
          return json({ data: [...state.upstreams, ...state.archivedUpstreams] });
        default:
          return json({ data: state.upstreams });
      }
    },
  },
  {
    method: "POST",
    pattern: /^\/upstreams$/,
    handler: (state, call) => {
      const body = call.body as Parameters<typeof createUpstream>[1];
      return {
        response: json(createUpstream(state, body), 201),
        label: `创建上游 ${body.name}`,
      };
    },
  },
  {
    method: "GET",
    pattern: /^\/upstreams\/names$/,
    handler: (state, call) => {
      const ids = new Set(call.url.searchParams.getAll("id"));
      return json({
        data: state.upstreams.filter(({ id }) => ids.has(id)).map(({ id, name }) => ({ id, name })),
      });
    },
  },
  {
    method: "GET",
    pattern: /^\/upstreams\/([^/]+)$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[2]);
      const upstream = state.upstreams.find((row) => row.id === id);
      return upstream ? json(upstream) : notFound("上游");
    },
  },
  {
    method: "PUT",
    pattern: /^\/upstreams\/([^/]+)$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[2]);
      const updated = updateUpstream(state, id, call.body as Parameters<typeof updateUpstream>[2]);
      return updated
        ? { response: json(updated), label: `更新上游 ${updated.name}` }
        : notFound("上游");
    },
  },
  {
    method: "PUT",
    pattern: /^\/upstreams\/([^/]+)\/models\/([^/]+)\/tier$/,
    handler: (state, call) => {
      const parts = call.path.split("/");
      const upstreamId = decodeURIComponent(parts[2] ?? "");
      const modelId = decodeURIComponent(parts[4] ?? "");
      const body = call.body;
      if (!body || typeof body !== "object") {
        return failure(422, "validation_failed", "invalid binding tier", [
          { path: "tier", reason: "must be a tier or null" },
        ]);
      }
      const tier = Reflect.get(body, "tier");
      const revision = Reflect.get(body, "capabilities_revision");
      if (!validTier(tier)) {
        return failure(422, "validation_failed", "invalid binding tier", [
          {
            path: "tier",
            reason: "must be primary, standard, last_resort, blocked, disabled or null",
          },
        ]);
      }
      if (typeof revision !== "number" || !Number.isInteger(revision) || revision < 1) {
        return failure(422, "validation_failed", "capabilities revision is invalid", [
          { path: "capabilities_revision", reason: "must be at least 1" },
        ]);
      }
      const result = setBindingTier(
        state,
        upstreamId,
        modelId,
        tier as Parameters<typeof setBindingTier>[3],
        revision,
      );
      return result.ok
        ? { response: json(result.upstream), label: `设置 ${modelId} 档位` }
        : failure(result.status, result.code, result.message);
    },
  },
  {
    method: "DELETE",
    pattern: /^\/upstreams\/([^/]+)$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[2]);
      return archiveUpstream(state, id)
        ? { response: new Response(null, { status: 204 }), label: `归档上游 ${id}` }
        : notFound("上游");
    },
  },
  {
    method: "POST",
    pattern: /^\/upstreams\/([^/]+)\/archive$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[2]);
      const reason = bodyString(call.body, "reason") || null;
      return archiveUpstream(state, id, reason)
        ? { response: new Response(null, { status: 204 }), label: `归档上游 ${id}` }
        : notFound("上游");
    },
  },
  {
    method: "POST",
    pattern: /^\/upstreams\/([^/]+)\/restore$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[2]);
      const result = restoreUpstream(state, id);
      if (result.conflict) {
        return failure(
          409,
          "insecure_upstreams_present",
          "active upstreams still require relaxed egress",
          [
            {
              path: `upstreams.${id}.base_url`,
              reason: `${result.name ?? "upstream"}: ${result.conflict}`,
            },
          ],
        );
      }
      return result.restored
        ? { response: new Response(null, { status: 204 }), label: `恢复上游 ${id}` }
        : notFound("上游");
    },
  },
  {
    method: "POST",
    pattern: /^\/upstreams\/([^/]+)\/purge$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[2]);
      const archived = state.archivedUpstreams.find((upstream) => upstream.id === id);
      if (!archived) return notFound("上游");
      if (archived.external_reference_count > 0) {
        return failure(409, "upstream_referenced", "上游仍被其他资源引用，不能永久删除。", [
          { path: "external_references", reason: "仍有外部引用" },
        ]);
      }
      return purgeUpstream(state, id)
        ? { response: new Response(null, { status: 204 }), label: `永久删除上游 ${id}` }
        : notFound("上游");
    },
  },
  {
    method: "POST",
    pattern: /^\/upstreams\/([^/]+)\/test$/,
    handler: () => json({ ok: true, status: 200, duration_ms: 42, error: null }),
  },
  {
    method: "POST",
    pattern: /^\/upstreams\/models\/fetch$/,
    // A plain Response skips the Inspector's mutation log: this probe writes nothing.
    handler: (state) => {
      const behavior = presetFor(state.scene, state.preset).modelFetch;
      if (behavior === "error")
        return failure(502, "upstream_unavailable", "could not read the upstream model list", [
          { path: "base_url", reason: "upstream returned HTTP 401 for /v1/models" },
        ]);
      return json({ data: behavior === "empty" ? [] : (behavior ?? []) });
    },
  },
  {
    method: "GET",
    pattern: /^\/egress-proxies$/,
    handler: (state) => json({ data: state.egressProxies }),
  },
  {
    method: "POST",
    pattern: /^\/egress-proxies$/,
    handler: (state, call) => {
      const body = call.body as EgressProxyInput;
      return {
        response: json(createEgressProxy(state, body), 201),
        label: `创建出站代理 ${body.name}`,
      };
    },
  },
  {
    method: "GET",
    pattern: /^\/egress-proxies\/([^/]+)$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[2]);
      const proxy = state.egressProxies.find((row) => row.id === id);
      return proxy ? json(proxy) : notFound("出站代理");
    },
  },
  {
    method: "PUT",
    pattern: /^\/egress-proxies\/([^/]+)$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[2]);
      const body = call.body as EgressProxyInput;
      const current = state.egressProxies.find((proxy) => proxy.id === id);
      if (!current) return notFound("出站代理");
      const serverChanged = body.server !== undefined && body.server.trim() !== current.server;
      if (
        current.source === "subscription" &&
        ((body.protocol !== undefined && body.protocol !== current.protocol) ||
          serverChanged ||
          (body.port !== undefined && body.port !== current.port) ||
          body.transport !== undefined ||
          body.tls !== undefined ||
          body.credentials !== undefined)
      )
        return failure(422, "egress_profile_read_only", "订阅节点的连接字段只读", [
          { path: "protocol", reason: "only name and enabled may change" },
        ]);
      if (current.source_state === "missing" && body.enabled)
        return failure(409, "egress_profile_missing", "缺失的订阅节点不能启用", [
          { path: "enabled", reason: "wait for the node to reappear" },
        ]);
      const updated = updateEgressProxy(state, id, body);
      return updated
        ? { response: json(updated), label: `更新出站代理 ${updated.name}` }
        : notFound("出站代理");
    },
  },
  {
    method: "DELETE",
    pattern: /^\/egress-proxies\/([^/]+)$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[2]);
      const proxy = state.egressProxies.find((row) => row.id === id);
      if (proxy?.source === "subscription" && proxy.source_state !== "missing")
        return failure(409, "egress_profile_managed", "订阅节点不能单独删除");
      // 被上游引用的档案与真实 API 一致：409 + egress_proxy_id 字段路径。
      const bound = egressReferences(state, id);
      if (bound.length > 0)
        return failure(409, "conflict", "出站代理与现有状态冲突", [
          {
            path: "egress_proxy_ids",
            reason: `upstream ${bound[0].id} still binds this profile`,
          },
        ]);
      return removeEgressProxy(state, id)
        ? { response: new Response(null, { status: 204 }), label: `删除出站代理 ${id}` }
        : notFound("出站代理");
    },
  },
  {
    method: "POST",
    pattern: /^\/egress-proxies\/([^/]+)\/test$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[2]);
      const result = testEgressProxy(state, id);
      return result
        ? { response: json(result), label: `测试出站代理 ${id}` }
        : notFound("出站代理");
    },
  },
  {
    method: "POST",
    pattern: /^\/proxy-imports\/preview$/,
    handler: (_state, call) => json(previewProxyImport(bodyString(call.body, "content"))),
  },
  {
    method: "POST",
    pattern: /^\/proxy-imports$/,
    handler: (state, call) => {
      const result = commitProxyImport(state, bodyString(call.body, "content"));
      if (result.parsed === 0) {
        return failure(422, "proxy_import_empty", "proxy import contains no valid nodes");
      }
      return { response: json(result), label: `批量导入代理节点（新增 ${result.imported ?? 0}）` };
    },
  },
];
