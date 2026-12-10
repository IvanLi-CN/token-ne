import type { AuthSettingsInput, LoginRequest } from "../../lib/api";
import { config, login, logout, me } from "./auth";
import { fixtureId } from "./fixture-kit";
import {
  applyAuthSettings,
  applyGeneralSettings,
  createSystemAPIKey,
  revokeSystemAPIKey,
  setFeature,
} from "./mutations";
import { applyUpstreamEgress } from "./mutations-egress";
import { failure, json, notFound, type Route } from "./transport-http";

export const authRoutes: Route[] = [
  {
    method: "GET",
    pattern: /^\/version$/,
    handler: (state) => json(state.version),
  },
  {
    method: "GET",
    pattern: /^\/auth\/me$/,
    handler: (state) => {
      const admin = me(state);
      return admin ? json(admin) : failure(401, "unauthenticated", "演示场景要求重新登录。");
    },
  },
  { method: "GET", pattern: /^\/auth\/config$/, handler: () => json(config()) },
  {
    method: "POST",
    pattern: /^\/auth\/login$/,
    handler: (state, call) => {
      const body = (call.body ?? {}) as Partial<LoginRequest>;
      const admin = login(state, {
        username: String(body.username ?? ""),
        password: String(body.password ?? ""),
      });
      if (!admin) return failure(401, "invalid_credentials", "演示登录需要用户名与密码。");
      return { response: json(admin), label: "演示登录" };
    },
  },
  {
    method: "POST",
    pattern: /^\/auth\/logout$/,
    handler: (state) => {
      logout(state);
      return new Response(null, { status: 204 });
    },
  },
  {
    method: "GET",
    pattern: /^\/settings\/auth$/,
    handler: (state) => json(state.authSettings),
  },
  {
    method: "PUT",
    pattern: /^\/settings\/auth$/,
    handler: (state, call) => {
      const input = (call.body ?? {}) as AuthSettingsInput;
      const result = applyAuthSettings(state, {
        revision: Number(input.revision),
        oidc_enabled: Boolean(input.oidc_enabled),
        issuer_url: input.issuer_url ?? null,
        client_id: input.client_id ?? null,
        ...(input.client_secret === undefined ? {} : { client_secret: input.client_secret }),
        scopes: Array.isArray(input.scopes) ? input.scopes : [],
        local_login_enabled: Boolean(input.local_login_enabled),
        session_ttl_hours: Number(input.session_ttl_hours),
      });
      if (result.conflict) return failure(409, "revision_conflict", "设置已被其他管理员修改。");
      return { response: json(result.settings), label: "保存认证设置" };
    },
  },
  {
    method: "GET",
    pattern: /^\/settings\/general$/,
    handler: (state) => json(state.generalSettings),
  },
  {
    method: "GET",
    pattern: /^\/settings\/upstream-egress$/,
    handler: (state) => json(state.upstreamEgress),
  },
  {
    method: "PUT",
    pattern: /^\/settings\/upstream-egress$/,
    handler: (state, call) => {
      const body = call.body;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return failure(400, "malformed_request", "request must be a JSON object");
      }
      const raw = "allow_insecure_upstreams" in body ? body.allow_insecure_upstreams : undefined;
      if (typeof raw !== "boolean") {
        return failure(422, "validation_failed", "invalid upstream egress settings", [
          { path: "allow_insecure_upstreams", reason: "is required" },
        ]);
      }
      const result = applyUpstreamEgress(state, raw);
      if (result.reason === "conflict") {
        return failure(
          409,
          "insecure_upstreams_present",
          "active upstreams still require relaxed egress",
          (result.conflicts ?? []).map((conflict) => ({
            path: `upstreams.${conflict.id}.base_url`,
            reason: `${conflict.name}: ${conflict.reason}`,
          })),
        );
      }
      return { response: json(state.upstreamEgress), label: "保存上游连接策略" };
    },
  },
  {
    method: "DELETE",
    pattern: /^\/settings\/upstream-egress$/,
    handler: (state) => {
      const result = applyUpstreamEgress(state, false);
      if (result.reason === "conflict") {
        return failure(
          409,
          "insecure_upstreams_present",
          "active upstreams still require relaxed egress",
          (result.conflicts ?? []).map((conflict) => ({
            path: `upstreams.${conflict.id}.base_url`,
            reason: `${conflict.name}: ${conflict.reason}`,
          })),
        );
      }
      state.upstreamEgress = {
        allow_insecure_upstreams: false,
        effective_source: { allow_insecure_upstreams: "default" },
      };
      return { response: json(state.upstreamEgress), label: "恢复上游连接部署默认值" };
    },
  },
  {
    method: "PUT",
    pattern: /^\/settings\/general$/,
    handler: (state, call) => {
      const body = call.body;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return failure(400, "malformed_request", "request must be a JSON object");
      }
      const timezone = "timezone" in body ? body.timezone : undefined;
      if (timezone !== undefined && timezone !== null && typeof timezone !== "string") {
        return failure(400, "malformed_request", "invalid JSON field type", [
          { path: "timezone", reason: "invalid field type" },
        ]);
      }
      const result = applyGeneralSettings(state, timezone ?? null);
      if (result.reason) {
        if (result.reason === "required") {
          return failure(422, "validation_failed", "required field missing", [
            { path: "timezone", reason: "is required and cannot be null" },
          ]);
        }
        return failure(422, "validation_failed", "invalid general settings", [
          { path: "timezone", reason: "must be an IANA timezone region name" },
        ]);
      }
      return { response: json(state.generalSettings), label: "保存业务时区" };
    },
  },
  {
    method: "GET",
    pattern: /^\/system-api-keys$/,
    handler: (state) => json({ data: state.systemAPIKeys }),
  },
  {
    method: "POST",
    pattern: /^\/system-api-keys$/,
    handler: (state, call) => {
      const body = (call.body ?? {}) as { name?: unknown; scopes?: unknown };
      const name = typeof body.name === "string" ? body.name.trim() : "";
      const scopes = Array.isArray(body.scopes) ? body.scopes : [];
      const valid = new Set(["upstreams:write", "upstreams:read", "models:fetch"]);
      if (!name || scopes.length === 0 || scopes.some((scope) => !valid.has(String(scope)))) {
        return failure(422, "validation_failed", "系统 API Key 参数无效。");
      }
      const created = createSystemAPIKey(state, {
        name,
        scopes: scopes as Array<"upstreams:write" | "upstreams:read" | "models:fetch">,
      });
      return { response: json(created, 201), label: `创建系统 API Key ${name}` };
    },
  },
  {
    method: "DELETE",
    pattern: /^\/system-api-keys\/([^/]+)$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[2]);
      return revokeSystemAPIKey(state, id)
        ? { response: new Response(null, { status: 204 }), label: `撤销系统 API Key ${id}` }
        : notFound("系统 API Key");
    },
  },
  {
    method: "GET",
    pattern: /^\/features$/,
    handler: (state) => json({ data: state.features }),
  },
  {
    method: "PUT",
    pattern: /^\/features\/([^/]+)$/,
    handler: (state, call) => {
      const key = decodeURIComponent(call.path.split("/")[2]);
      const body = (call.body ?? {}) as {
        value?: boolean | string | number;
        enabled?: boolean;
        expected_revision?: number;
      };
      const target = state.features.find((item) => item.key === key);
      if (!target) return failure(404, "feature_unknown", "功能不存在。");
      if (body.enabled !== undefined && body.value !== undefined)
        return failure(422, "validation_failed", "功能请求无效。");
      if (body.enabled !== undefined && target.control.type !== "toggle")
        return failure(422, "validation_failed", "功能请求无效。");
      const value = body.enabled !== undefined ? body.enabled : body.value;
      const options = target.control.options;
      const valid =
        target.control.type === "toggle"
          ? typeof value === "boolean"
          : target.control.type === "number"
            ? typeof value === "number" &&
              Number.isFinite(value) &&
              (target.control.min === undefined || value >= target.control.min) &&
              (target.control.max === undefined || value <= target.control.max)
            : typeof value === "string" && (options === undefined || options.includes(value));
      if (
        !valid ||
        value === undefined ||
        typeof body.expected_revision !== "number" ||
        !Number.isInteger(body.expected_revision) ||
        body.expected_revision < 0
      )
        return failure(422, "validation_failed", "功能请求无效。");
      const result = setFeature(state, key, value, body.expected_revision);
      if (result.conflict || !result.feature)
        return failure(409, "conflict", "功能 revision 已变化，请刷新后重试。");
      return { response: json(result.feature), label: "更新功能" };
    },
  },
  {
    method: "POST",
    pattern: /^\/settings\/auth\/test$/,
    handler: (state) =>
      json({
        ok: true,
        discovery: {
          issuer: state.authSettings.issuer_url ?? `https://${fixtureId("issuer")}.invalid`,
          authorization_endpoint: `https://${fixtureId("issuer")}.invalid/authorize`,
          token_endpoint: `https://${fixtureId("issuer")}.invalid/token`,
          jwks_uri: `https://${fixtureId("issuer")}.invalid/jwks`,
        },
        warnings: ["demo 只验证 discovery 形状，不发起真实请求。"],
      }),
  },
  {
    method: "POST",
    pattern: /^\/auth\/oidc\/bind\/start$/,
    handler: () => failure(422, "oidc_unavailable", "demo 不提供 OIDC 登录或绑定跳转。"),
  },
  {
    // The login page's OIDC link is a document navigation that window.fetch
    // cannot intercept, so the start endpoints stay explicitly unavailable.
    method: "GET",
    pattern: /^\/auth\/oidc\/(start|callback)$/,
    handler: () => failure(422, "oidc_unavailable", "demo 不提供 OIDC 登录或绑定跳转。"),
  },
];
