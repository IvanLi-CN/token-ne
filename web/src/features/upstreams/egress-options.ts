import type { EgressProtocol, EgressTLSMode, EgressTransportNetwork, EgressXHTTPMode } from "./api";

export const egressProtocols: { value: EgressProtocol; label: string }[] = [
  { value: "http", label: "HTTP CONNECT" },
  { value: "socks5", label: "SOCKS5" },
  { value: "shadowsocks", label: "Shadowsocks（AEAD）" },
  { value: "vmess", label: "VMess" },
  { value: "vless", label: "VLESS" },
  { value: "trojan", label: "Trojan" },
];
export const egressNetworks: { value: EgressTransportNetwork; label: string }[] = [
  { value: "tcp", label: "TCP" },
  { value: "ws", label: "WebSocket" },
  { value: "grpc", label: "gRPC" },
  { value: "httpupgrade", label: "HTTPUpgrade" },
  { value: "xhttp", label: "XHTTP" },
];
export const egressXHTTPModes: {
  value: EgressXHTTPMode;
  label: string;
}[] = [
  { value: "auto", label: "auto" },
  { value: "packet-up", label: "packet-up" },
  { value: "stream-up", label: "stream-up" },
  { value: "stream-one", label: "stream-one" },
];
export const egressTLSModes: { value: EgressTLSMode; label: string }[] = [
  { value: "none", label: "无 TLS" },
  { value: "tls", label: "TLS" },
  { value: "reality", label: "REALITY" },
];
export const shadowCiphers = [
  "aes-128-gcm",
  "aes-256-gcm",
  "chacha20-ietf-poly1305",
  "chacha20-poly1305",
  "xchacha20-ietf-poly1305",
];
