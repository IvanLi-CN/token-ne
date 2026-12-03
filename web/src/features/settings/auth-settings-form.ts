import type { AuthSettings, AuthSettingsInput } from "../../lib/api";

const sourceNames: Record<string, string> = {
  database: "数据库",
  environment: "环境变量",
  default: "默认值",
};

export function sourceText(settings: AuthSettings, field: string): string {
  const source = settings.effective_source[field] ?? "default";
  return sourceNames[source] ?? source;
}

export function buildAuthSettingsInput(
  value: AuthSettings,
  data: FormData,
  clearSecret: boolean,
): AuthSettingsInput {
  const secret = clearSecret ? "" : String(data.get("client_secret") ?? "");
  return {
    revision: value.revision,
    oidc_enabled: data.has("oidc_enabled"),
    issuer_url: String(data.get("issuer_url") ?? "").trim() || null,
    client_id: String(data.get("client_id") ?? "").trim() || null,
    scopes: String(data.get("scopes") ?? "")
      .trim()
      .split(/\s+/)
      .filter(Boolean),
    local_login_enabled: data.has("local_login_enabled"),
    session_ttl_hours: Math.round(Number(data.get("session_ttl_days")) * 24),
    ...(secret ? { client_secret: secret } : {}),
    ...(clearSecret ? { client_secret: "" } : {}),
  };
}

export function describeAuthSettingsChanges(
  value: AuthSettings,
  body: AuthSettingsInput,
): string[] {
  const changes: string[] = [];
  if (value.local_login_enabled && !body.local_login_enabled) changes.push("关闭本地登录");
  if (!value.local_login_enabled && body.local_login_enabled) changes.push("启用本地登录");
  if ((value.issuer_url ?? "") !== (body.issuer_url ?? "")) changes.push("修改 issuer");
  if ((value.client_id ?? "") !== (body.client_id ?? "")) changes.push("修改 client ID");
  if (value.scopes.join(" ") !== body.scopes.join(" ")) changes.push("修改 scopes");
  if (value.session_ttl_hours !== body.session_ttl_hours) changes.push("修改会话 TTL");
  if (body.client_secret === "") changes.push("清除 client secret");
  else if (body.client_secret !== undefined) changes.push("修改 client secret");
  if (value.oidc_enabled !== body.oidc_enabled)
    changes.push(body.oidc_enabled ? "启用 OIDC" : "关闭 OIDC");
  return changes;
}
