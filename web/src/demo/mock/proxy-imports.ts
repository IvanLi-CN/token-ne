import type { ProxyImportEntry, ProxyImportView } from "../../features/proxy/api";
import type {
  EgressProxyInput,
  EgressTLSOptions,
  EgressTransportOptions,
} from "../../features/upstreams/api";
import { fixturePrefix, nextFixtureId } from "./fixture-kit";
import { egressView } from "./mutations";
import type { DemoState } from "./state-types";

const demoImportProtocols: Record<string, true> = {
  http: true,
  https: true,
  socks5: true,
  socks5h: true,
  shadowsocks: true,
  ss: true,
  vmess: true,
  vless: true,
  trojan: true,
};

interface DemoImportNode {
  entry: ProxyImportEntry;
  transport: EgressTransportOptions;
  tls: EgressTLSOptions;
  credentials: unknown;
  identity: string;
}

interface DemoImportParse {
  format: string;
  nodes: DemoImportNode[];
  issues: ProxyImportEntry[];
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record)
        .sort()
        .map((key) => [key, canonicalValue(record[key])]),
    );
  }
  return value;
}

/**
 * Demo 身份与真实 `proxyimport.Identity` 同构：协议、小写主机、端口、归一化
 * 传输/TLS 以及规范化凭据。凭据令牌只用于身份比较，从不进入响应。
 */
function demoImportIdentity(
  protocol: string | undefined,
  server: string | undefined,
  port: number | undefined,
  transport: unknown,
  tls: unknown,
  credentials: unknown,
): string {
  const transportValue: Record<string, unknown> =
    transport && typeof transport === "object" && !Array.isArray(transport)
      ? { network: "tcp", ...(transport as Record<string, unknown>) }
      : { network: "tcp" };
  if (transportValue.network === "xhttp" && !transportValue.mode) transportValue.mode = "auto";
  const tlsValue =
    tls && typeof tls === "object" && !Array.isArray(tls)
      ? { mode: protocol === "trojan" ? "tls" : "none", ...(tls as Record<string, unknown>) }
      : { mode: protocol === "trojan" ? "tls" : "none" };
  const credentialValue =
    credentials && typeof credentials === "object" && Object.keys(credentials).length === 0
      ? null
      : credentials;
  return JSON.stringify([
    protocol ?? "",
    (server ?? "").toLowerCase(),
    port ?? 0,
    canonicalValue(transportValue),
    canonicalValue(tlsValue),
    canonicalValue(credentialValue ?? null),
  ]);
}

function demoImportTransport(url: URL): EgressTransportOptions {
  const transport: EgressTransportOptions = {};
  let network = (url.searchParams.get("type") ?? url.searchParams.get("net") ?? "").toLowerCase();
  if (network === "raw") network = "tcp";
  if (network === "http-upgrade") network = "httpupgrade";
  if (network === "splithttp" || network === "split-http") network = "xhttp";
  if (
    network === "tcp" ||
    network === "ws" ||
    network === "grpc" ||
    network === "httpupgrade" ||
    network === "xhttp"
  )
    transport.network = network;
  const path = url.searchParams.get("path");
  if (path) transport.path = path;
  const host = url.searchParams.get("host");
  if (host) transport.host = host;
  const service = url.searchParams.get("serviceName") ?? url.searchParams.get("service_name");
  if (service) transport.service_name = service;
  const mode = url.searchParams.get("mode");
  if (mode === "auto" || mode === "packet-up" || mode === "stream-up" || mode === "stream-one")
    transport.mode = mode;
  if (transport.network === "xhttp") {
    if (!transport.mode) transport.mode = "auto";
    const extra = url.searchParams.get("extra");
    if (extra) {
      try {
        const parsed = JSON.parse(extra) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          transport.extra = parsed as Record<string, unknown>;
        }
      } catch {
        // Malformed extra is rejected by the real parser; leave it absent here.
      }
    }
  }
  return transport;
}

function demoImportTLS(url: URL): EgressTLSOptions {
  const tls: EgressTLSOptions = {};
  const security = (url.searchParams.get("security") ?? "").toLowerCase();
  if (security === "tls" || security === "reality" || security === "none") tls.mode = security;
  const serverName =
    url.searchParams.get("sni") ??
    url.searchParams.get("serverName") ??
    url.searchParams.get("servername");
  if (serverName) tls.server_name = serverName;
  const alpn = url.searchParams.get("alpn");
  if (alpn) tls.alpn = alpn.split(",").filter(Boolean);
  const fingerprint = url.searchParams.get("fp");
  if (fingerprint) tls.fingerprint = fingerprint;
  const publicKey = url.searchParams.get("pbk");
  if (publicKey) tls.public_key = publicKey;
  const shortId = url.searchParams.get("sid");
  if (shortId) tls.short_id = shortId;
  return tls;
}

function demoImportNode(
  line: string,
  index: number,
): { node: DemoImportNode } | { issue: ProxyImportEntry } {
  const trimmed = line.trim();
  try {
    const url = new URL(trimmed);
    const rawProtocol = url.protocol.replace(":", "");
    if ((rawProtocol === "vmess" || rawProtocol === "ss") && !trimmed.includes("@")) {
      throw new Error("base64 share payload is not supported by the demo parser");
    }
    if (!demoImportProtocols[rawProtocol]) throw new Error("unsupported protocol");
    const protocol =
      rawProtocol === "socks5h"
        ? "socks5"
        : rawProtocol === "ss"
          ? "shadowsocks"
          : rawProtocol === "https"
            ? "http"
            : rawProtocol;
    const port = Number(url.port) || (rawProtocol === "http" ? 80 : 443);
    const name = decodeURIComponent(url.hash.replace(/^#/, ""));
    const hasCredentials = Boolean(url.username || url.password);
    const credentials = hasCredentials ? { username: url.username, password: url.password } : null;
    const transport = demoImportTransport(url);
    const tls = demoImportTLS(url);
    if ((rawProtocol === "https" || rawProtocol === "trojan") && tls.mode === undefined)
      tls.mode = "tls";
    return {
      node: {
        entry: {
          line: index + 1,
          name: name || `${protocol}://${url.hostname}`,
          protocol,
          server: url.hostname,
          port,
          transport: demoImportTransportView(transport),
          tls: demoImportTLSView(tls),
          has_credentials: hasCredentials,
          status: "valid",
        },
        transport,
        tls,
        credentials,
        identity: demoImportIdentity(protocol, url.hostname, port, transport, tls, credentials),
      },
    };
  } catch {
    return {
      issue: {
        line: index + 1,
        status: "invalid",
        code: "proxy_import_invalid_node",
        message: "无法识别的代理节点",
      },
    };
  }
}

function demoClashNode(
  fields: Record<string, string>,
  index: number,
): { node: DemoImportNode } | { issue: ProxyImportEntry } {
  const line = Number(fields.__line ?? index + 1);
  const rawProtocol = (fields.type ?? "").toLowerCase();
  const protocol =
    rawProtocol === "ss"
      ? "shadowsocks"
      : rawProtocol === "https"
        ? "http"
        : rawProtocol === "socks5h"
          ? "socks5"
          : rawProtocol;
  const server = (fields.server ?? "").replace(/^["']|["']$/g, "");
  const port = Number(fields.port);
  if (
    !demoImportProtocols[rawProtocol] ||
    !server ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  ) {
    return {
      issue: {
        line,
        status: "invalid",
        code: "proxy_import_invalid_node",
        message: "Clash 节点缺少受支持的 type/server/port",
      },
    };
  }
  const value = (key: string) => (fields[key] ?? "").replace(/^["']|["']$/g, "");
  const network = value("network").toLowerCase();
  const transport: EgressTransportOptions = {};
  if (["tcp", "ws", "grpc", "httpupgrade", "xhttp"].includes(network))
    transport.network = network as EgressTransportOptions["network"];
  if (value("path")) transport.path = value("path");
  if (value("host")) transport.host = value("host");
  const tlsEnabled = value("tls") === "true" || rawProtocol === "https";
  const tls: EgressTLSOptions = tlsEnabled ? { mode: "tls" } : {};
  if (value("servername") || value("sni")) tls.server_name = value("servername") || value("sni");
  const credentials =
    fields.uuid || fields.password || fields.cipher
      ? { uuid: fields.uuid, flow: fields.flow, password: fields.password, cipher: fields.cipher }
      : null;
  const name = (fields.name ?? "").replace(/^["']|["']$/g, "") || `${protocol}://${server}`;
  return {
    node: {
      entry: {
        line,
        name,
        protocol,
        server,
        port,
        transport: demoImportTransportView(transport),
        tls: demoImportTLSView(tls),
        has_credentials: Boolean(credentials),
        status: "valid",
      },
      transport,
      tls,
      credentials,
      identity: demoImportIdentity(protocol, server, port, transport, tls, credentials),
    },
  };
}

function parseDemoClash(content: string): DemoImportParse {
  const fieldsList: Record<string, string>[] = [];
  let current: Record<string, string> | undefined;
  let inProxies = false;
  for (const [lineIndex, line] of content.split(/\r?\n/).entries()) {
    const lineNo = lineIndex + 1;
    if (/^proxies:\s*$/.test(line)) {
      inProxies = true;
      continue;
    }
    if (!inProxies) continue;
    if (/^\S/.test(line)) break;
    const start = /^\s*-\s+(?=[A-Za-z0-9_-]+:|[{])/.exec(line);
    if (start) {
      if (current) fieldsList.push(current);
      current = { __line: String(lineNo) };
      const rest = line.slice(start[0].length);
      const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(rest);
      if (match) current[match[1]] = match[2].trim();
      continue;
    }
    const match = /^\s+([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (match && current) current[match[1]] = match[2].trim();
  }
  if (current) fieldsList.push(current);
  const nodes: DemoImportNode[] = [];
  const issues: ProxyImportEntry[] = [];
  fieldsList.forEach((fields, index) => {
    const parsed = demoClashNode(fields, index);
    if ("node" in parsed) nodes.push(parsed.node);
    else issues.push(parsed.issue);
  });
  return { format: "clash", nodes, issues };
}

function parseDemoImport(content: string): DemoImportParse {
  if (/^proxies:\s*$/m.test(content)) return parseDemoClash(content);
  const raw = content.trim();
  const format = /^proxies:/.test(raw) ? "clash" : raw.includes("://") ? "raw" : "base64";
  if (!raw.includes("://")) {
    const decoded = decodeDemoBase64(raw);
    if (decoded && decoded.trim() !== raw) {
      const parsed = parseDemoImport(decoded);
      return { format: "base64", nodes: parsed.nodes, issues: parsed.issues };
    }
  }
  if (!raw.includes("://")) {
    return {
      format,
      nodes: [],
      issues: [
        {
          line: 1,
          status: "invalid",
          code: "proxy_subscription_parse_failed",
          message: "demo 只模拟 Raw URI 与 Clash 的可见预览",
        },
      ],
    };
  }
  const nodes: DemoImportNode[] = [];
  const issues: ProxyImportEntry[] = [];
  content.split(/\r?\n/).forEach((line, index) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("//")) return;
    const parsed = demoImportNode(trimmed, index);
    if ("node" in parsed) nodes.push(parsed.node);
    else issues.push(parsed.issue);
  });
  return { format, nodes, issues };
}

function demoImportTransportView(transport: { network?: string; mode?: string }): string {
  return JSON.stringify({
    network: transport.network ?? "tcp",
    ...(transport.mode ? { mode: transport.mode } : {}),
  });
}

function demoImportTLSView(tls: { mode?: string }): string {
  return JSON.stringify(tls.mode ? { mode: tls.mode } : {});
}

function decodeDemoBase64(value: string): string | undefined {
  const compact = value.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
  if (!compact || compact.length % 4 === 1) return undefined;
  const padded = compact + "=".repeat((4 - (compact.length % 4)) % 4);
  try {
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  } catch {
    return undefined;
  }
}

export function previewProxyImport(content: string): ProxyImportView {
  const parsed = parseDemoImport(content);
  const seen = new Set<string>();
  const kept: DemoImportNode[] = [];
  const duplicates: ProxyImportEntry[] = [];
  for (const node of parsed.nodes) {
    if (seen.has(node.identity)) {
      duplicates.push({
        ...node.entry,
        status: "duplicate",
        code: "duplicate",
        message: "duplicate node identity",
      });
      continue;
    }
    seen.add(node.identity);
    kept.push(node);
  }
  const nameCounts = new Map<string, number>();
  for (const node of kept) {
    const name = node.entry.name ?? "demo-scene-imported-node";
    nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
  }
  const entries: ProxyImportEntry[] = [];
  for (const node of kept) {
    const name = node.entry.name ?? "demo-scene-imported-node";
    if ((nameCounts.get(name) ?? 0) > 1) {
      entries.push({
        ...node.entry,
        status: "invalid",
        code: "duplicate_name",
        message: "normalized display name is duplicated in this import",
      });
    } else {
      entries.push(node.entry);
    }
  }
  return { format: parsed.format, entries: [...entries, ...duplicates, ...parsed.issues] };
}

export function commitProxyImport(
  state: DemoState,
  content: string,
): ProxyImportView & { parsed: number } {
  const parsed = parseDemoImport(content);
  const seen = new Set(
    state.egressProxies
      .filter((proxy) => proxy.source === "manual")
      .map((proxy) =>
        demoImportIdentity(
          proxy.protocol,
          proxy.server,
          proxy.port,
          proxy.transport,
          proxy.tls,
          Object.hasOwn(state.egressCredentialTokens, proxy.id)
            ? state.egressCredentialTokens[proxy.id]
            : proxy.has_credentials
              ? "present"
              : null,
        ),
      ),
  );
  const importedEntries: ProxyImportEntry[] = [];
  const duplicates: ProxyImportEntry[] = [];
  const kept: DemoImportNode[] = [];
  for (const node of parsed.nodes) {
    if (seen.has(node.identity)) {
      duplicates.push({
        line: node.entry.line,
        name: node.entry.name,
        status: "duplicate",
        code: "duplicate",
        message: "duplicate node identity",
      });
      continue;
    }
    seen.add(node.identity);
    kept.push(node);
  }
  const existingNames = new Set(state.egressProxies.map((proxy) => proxy.name));
  const nameCounts = new Map<string, number>();
  for (const node of kept) {
    const name = node.entry.name ?? "demo-scene-imported-node";
    nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
  }
  let imported = 0;
  let rejected = parsed.issues.length;
  for (const node of kept) {
    const name = node.entry.name ?? "demo-scene-imported-node";
    if ((nameCounts.get(name) ?? 0) > 1) {
      importedEntries.push({
        line: node.entry.line,
        name,
        status: "invalid",
        code: "duplicate_name",
        message: "normalized display name is duplicated in this import",
      });
      rejected += 1;
      continue;
    }
    if (existingNames.has(name)) {
      importedEntries.push({
        line: node.entry.line,
        name,
        status: "invalid",
        code: "conflict",
        message: "name is already used by an existing proxy",
      });
      rejected += 1;
      continue;
    }
    const proxy = egressView(state, nextFixtureId(state, "egress"), {
      name,
      protocol: (node.entry.protocol ?? "socks5") as EgressProxyInput["protocol"],
      server: node.entry.server ?? `imported-${fixturePrefix}.invalid`,
      port: node.entry.port ?? 1080,
      transport: node.transport,
      tls: node.tls,
      credentials: node.entry.has_credentials ? {} : undefined,
      enabled: false,
    });
    state.egressProxies = [...state.egressProxies, proxy];
    state.egressCredentialTokens[proxy.id] = node.credentials;
    importedEntries.push(node.entry);
    imported += 1;
  }
  return {
    format: parsed.format,
    entries: [...importedEntries, ...parsed.issues, ...duplicates],
    imported,
    skipped: duplicates.length,
    rejected,
    parsed: parsed.nodes.length,
  };
}
