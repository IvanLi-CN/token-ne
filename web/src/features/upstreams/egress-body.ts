import type {
  EgressProtocol,
  EgressProxyInput,
  EgressTLSMode,
  EgressTLSOptions,
  EgressTransportNetwork,
  EgressTransportOptions,
  EgressXHTTPMode,
} from "./api";

export type EgressCredentialAction = "keep" | "clear" | "replace";

function textValue(data: FormData, name: string): string {
  return String(data.get(name) ?? "").trim();
}

function egressTransport(
  data: FormData,
  network: EgressTransportNetwork,
  xhttpMode: EgressXHTTPMode,
): EgressTransportOptions {
  const transport: EgressTransportOptions = { network };
  const hostApplicable =
    network === "ws" || network === "httpupgrade" || network === "grpc" || network === "xhttp";
  const pathApplicable = network === "ws" || network === "httpupgrade" || network === "xhttp";
  if (hostApplicable && textValue(data, "transport_host"))
    transport.host = textValue(data, "transport_host");
  if (pathApplicable && textValue(data, "transport_path"))
    transport.path = textValue(data, "transport_path");
  if (network === "grpc" && textValue(data, "transport_service_name"))
    transport.service_name = textValue(data, "transport_service_name");
  if (network === "xhttp") {
    transport.mode = xhttpMode;
    const rawExtra = textValue(data, "transport_extra");
    if (rawExtra) {
      try {
        const parsed: unknown = JSON.parse(rawExtra);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
          throw new Error("XHTTP extra 必须是 JSON 对象");
        transport.extra = parsed as Record<string, unknown>;
      } catch {
        throw new Error("XHTTP extra 必须是合法的 JSON 对象。");
      }
    }
  }
  return transport;
}

function egressTLS(
  data: FormData,
  tlsMode: EgressTLSMode,
  network: EgressTransportNetwork,
): EgressTLSOptions {
  const tls: EgressTLSOptions = { mode: tlsMode };
  if (tlsMode !== "none" && textValue(data, "tls_server_name"))
    tls.server_name = textValue(data, "tls_server_name");
  if (tlsMode === "tls" || (network === "xhttp" && tlsMode === "reality")) {
    tls.alpn = textValue(data, "tls_alpn")
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
    if (textValue(data, "tls_fingerprint")) tls.fingerprint = textValue(data, "tls_fingerprint");
  }
  if (tlsMode === "reality") {
    if (textValue(data, "tls_fingerprint")) tls.fingerprint = textValue(data, "tls_fingerprint");
    if (textValue(data, "tls_public_key")) tls.public_key = textValue(data, "tls_public_key");
    if (textValue(data, "tls_short_id")) tls.short_id = textValue(data, "tls_short_id");
    if (textValue(data, "tls_spider_x")) tls.spider_x = textValue(data, "tls_spider_x");
  }
  return tls;
}

function egressCredentials(
  data: FormData,
  protocol: EgressProtocol,
  credentialAction: EgressCredentialAction,
): Record<string, string> | null | undefined {
  if (credentialAction === "clear") return null;
  if (credentialAction !== "replace") return undefined;
  const object: Record<string, string> = {};
  if (protocol === "http" || protocol === "socks5") {
    const username = String(data.get("credential_username") ?? "");
    if (username) object.username = username;
    const password = String(data.get("credential_password") ?? "");
    if (password) object.password = password;
  }
  if (protocol === "shadowsocks") {
    object.cipher = String(data.get("credential_cipher") ?? "");
    object.password = String(data.get("credential_password") ?? "");
  }
  if (protocol === "vmess" || protocol === "vless") {
    object.uuid = String(data.get("credential_uuid") ?? "");
    if (protocol === "vless") {
      const flow = String(data.get("credential_flow") ?? "");
      if (flow) object.flow = flow;
    }
  }
  if (protocol === "trojan") object.password = String(data.get("credential_password") ?? "");
  return object;
}

export interface EgressBodyInput {
  data: FormData;
  protocol: EgressProtocol;
  network: EgressTransportNetwork;
  xhttpMode: EgressXHTTPMode;
  tlsMode: EgressTLSMode;
  credentialAction: EgressCredentialAction;
  /** 订阅来源只提交本地别名与启用状态，transport/tls/凭据由订阅维护。 */
  subscription: boolean;
}

/**
 * 把编辑器表单映射成一次请求体。只保存所选传输有意义的字段；XHTTP extra
 * 不是 JSON 对象时抛出错误，调用方把错误呈现到表单上。
 */
export function egressProxyBody({
  data,
  protocol,
  network,
  xhttpMode,
  tlsMode,
  credentialAction,
  subscription,
}: EgressBodyInput): EgressProxyInput {
  const transport = egressTransport(data, network, xhttpMode);
  const tls = egressTLS(data, tlsMode, network);
  const credentials = egressCredentials(data, protocol, credentialAction);
  const name = String(data.get("name"));
  const server = String(data.get("server"));
  const port = Number(data.get("port"));
  const enabled = data.has("enabled");
  if (subscription) return { name, protocol, server, port, enabled };
  return {
    name,
    protocol,
    server,
    port,
    transport,
    tls,
    enabled,
    ...(credentials === undefined ? {} : { credentials }),
  };
}
