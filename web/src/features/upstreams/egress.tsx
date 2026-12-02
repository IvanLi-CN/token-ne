import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useEffect, useState } from "react";
import { Link, useBlocker, useNavigate, useParams } from "react-router";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { FieldFailure, fieldInvalid } from "../../components/field-errors";
import {
  Button,
  ErrorState,
  PageHeader,
  Spinner,
  StatusBadge,
  Switch,
} from "../../components/primitives";
import { Select } from "../../components/select";
import { queryKeys } from "../../lib/query-client";
import { errorMessage, Field, FormError } from "../models/management";
import {
  type EgressProtocol,
  type EgressProxy,
  type EgressProxyTestResult,
  type EgressTLSMode,
  type EgressTLSOptions,
  type EgressTransportNetwork,
  type EgressTransportOptions,
  type EgressXHTTPMode,
  egressApi,
  type Upstream,
} from "./api";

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
  value: "auto" | "packet-up" | "stream-up" | "stream-one";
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
const shadowCiphers = [
  "aes-128-gcm",
  "aes-256-gcm",
  "chacha20-ietf-poly1305",
  "chacha20-poly1305",
  "xchacha20-ietf-poly1305",
];
const runtimeLabels: Record<string, string> = {
  pending: "等待对账",
  swapping: "交换中",
  ready: "就绪",
  degraded: "运行异常",
  disabled: "已停用",
};
const swapPhaseLabels: Record<string, string> = {
  staged_added: "已新增暂存出站",
  route_staged: "已切换到暂存路由",
  old_removed: "已移除旧出站",
  stable_added: "已按稳定 tag 新增",
  route_stable: "已切回稳定路由",
};

/**
 * 有效路由资格只有一个事实来源：控制面计算的 `effective_enabled`。
 * 管理员启用但运行态 pending/degraded 时同样不可用，绝不降级成“直连”。
 */
export function egressAvailable(proxy: EgressProxy): boolean {
  return proxy.enabled && proxy.effective_enabled;
}

export function egressStateLabel(proxy: EgressProxy): string {
  if (!proxy.enabled) return "已停用";
  const runtime = runtimeLabels[proxy.runtime_state] ?? proxy.runtime_state;
  if (proxy.runtime_state === "swapping" && proxy.swap_phase)
    return `${runtime} · ${swapPhaseLabels[proxy.swap_phase] ?? proxy.swap_phase}`;
  return runtime;
}

export function egressTone(proxy: EgressProxy): "success" | "warning" | "error" | "neutral" {
  if (!proxy.enabled) return "neutral";
  if (egressAvailable(proxy)) return "success";
  if (proxy.runtime_state === "degraded") return "error";
  return "warning";
}

/** 绑定选择器展示不可用原因；缺失节点只等待重新出现，不降级为直连。 */
export function egressUnavailableReason(proxy: EgressProxy): string {
  if (proxy.source_state === "missing") return "missing（已从订阅移除）";
  if (!proxy.enabled) return "已停用";
  return egressStateLabel(proxy);
}

/** 绑定上游的出站展示。绑定出站代理不可用时显示不可用，不显示直连。 */
export function upstreamEgressLabel(
  upstream: Upstream,
  proxies: EgressProxy[] | undefined,
): { label: string; tone: "success" | "warning" | "error" | "neutral" } {
  if (!upstream.egress_proxy_id) return { label: "直连", tone: "neutral" };
  const proxy = proxies?.find((row) => row.id === upstream.egress_proxy_id);
  if (!proxy) return { label: `出站代理 ${upstream.egress_proxy_id}（未加载）`, tone: "warning" };
  return egressAvailable(proxy)
    ? { label: `经 ${proxy.name}`, tone: "success" }
    : { label: `经 ${proxy.name} · 不可用`, tone: "error" };
}

function csv(value: string): string[] {
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

export function EgressTestAction({ proxy }: { proxy: EgressProxy }) {
  const [result, setResult] = useState<EgressProxyTestResult>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>();
  return (
    <div className="flex flex-col items-start gap-2">
      <Button
        variant="secondary"
        disabled={pending}
        onClick={() => {
          if (pending) return;
          setPending(true);
          setResult(undefined);
          setError(undefined);
          void egressApi
            .test(proxy.id)
            .then(setResult)
            .catch(setError)
            .finally(() => setPending(false));
        }}
      >
        {pending ? "测试中…" : "测试"}
      </Button>
      {!pending && !result && !error && <small className="muted">本次会话尚未测试</small>}
      {result && (
        <div role="status" className="max-w-72 whitespace-normal break-words">
          <StatusBadge tone={result.ok ? "neutral" : "error"}>
            {result.ok ? "出站可达" : "出站失败"}
          </StatusBadge>
          <p>
            HTTP {result.status ?? "未收到响应"} · {result.duration_ms} ms
          </p>
          {result.error_class && <p className="field-error">错误分类：{result.error_class}</p>}
        </div>
      )}
      <FormError error={error} />
    </div>
  );
}

export function EgressProxyEditor({
  proxy,
  onClose,
  onSaved,
}: {
  proxy: EgressProxy | null;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const [protocol, setProtocol] = useState<EgressProtocol>(proxy?.protocol ?? "socks5");
  const [network, setNetwork] = useState<EgressTransportNetwork>(
    proxy?.transport?.network ?? "tcp",
  );
  const [xhttpMode, setXhttpMode] = useState<EgressXHTTPMode>(proxy?.transport?.mode ?? "auto");
  const [tlsMode, setTLSMode] = useState<EgressTLSMode>(proxy?.tls?.mode ?? "none");
  // keep / clear / replace：省略、null、对象。凭据值本身从不进入组件状态。
  const [credentialAction, setCredentialAction] = useState<"keep" | "clear" | "replace">(
    proxy ? "keep" : "replace",
  );
  const [hasCredentials, setHasCredentials] = useState(proxy?.has_credentials ?? false);
  const [enabled, setEnabled] = useState(proxy?.enabled ?? false);
  const [dirty, setDirty] = useState(false);
  const [pending, setPending] = useState(false);
  const blocker = useBlocker(dirty && !pending);
  const [error, setError] = useState<unknown>();
  useEffect(() => {
    if (!dirty) return;
    const handler = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [dirty]);

  const pathApplicable = network === "ws" || network === "httpupgrade" || network === "xhttp";
  const hostApplicable =
    network === "ws" || network === "httpupgrade" || network === "grpc" || network === "xhttp";
  const serviceApplicable = network === "grpc";
  const xhttpApplicable = network === "xhttp";
  const tlsApplicable = tlsMode !== "none";
  const realityApplicable = tlsMode === "reality";
  const userPass = protocol === "http" || protocol === "socks5";
  const uuidCredentials = protocol === "vmess" || protocol === "vless";
  // XHTTP 只对 VLESS 开放；切换协议时把不再合法的传输退回 TCP。
  const availableNetworks = egressNetworks.filter(
    (option) => option.value !== "xhttp" || protocol === "vless",
  );

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    const transport: EgressTransportOptions = { network };
    const trimmed = (name: string) => String(data.get(name) ?? "").trim();
    if (hostApplicable && trimmed("transport_host")) transport.host = trimmed("transport_host");
    if (pathApplicable && trimmed("transport_path")) transport.path = trimmed("transport_path");
    if (serviceApplicable && trimmed("transport_service_name"))
      transport.service_name = trimmed("transport_service_name");
    if (xhttpApplicable) {
      transport.mode = xhttpMode;
      const rawExtra = trimmed("transport_extra");
      if (rawExtra) {
        try {
          const parsed: unknown = JSON.parse(rawExtra);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
            throw new Error("XHTTP extra 必须是 JSON 对象");
          transport.extra = parsed as Record<string, unknown>;
        } catch {
          setError(new Error("XHTTP extra 必须是合法的 JSON 对象。"));
          return;
        }
      }
    }
    const tls: EgressTLSOptions = { mode: tlsMode };
    if (tlsApplicable && trimmed("tls_server_name")) tls.server_name = trimmed("tls_server_name");
    if (tlsMode === "tls" || (xhttpApplicable && realityApplicable)) {
      tls.alpn = csv(trimmed("tls_alpn"));
      if (trimmed("tls_fingerprint")) tls.fingerprint = trimmed("tls_fingerprint");
    }
    if (realityApplicable) {
      if (trimmed("tls_fingerprint")) tls.fingerprint = trimmed("tls_fingerprint");
      if (trimmed("tls_public_key")) tls.public_key = trimmed("tls_public_key");
      if (trimmed("tls_short_id")) tls.short_id = trimmed("tls_short_id");
      if (trimmed("tls_spider_x")) tls.spider_x = trimmed("tls_spider_x");
    }
    let credentials: Record<string, string> | null | undefined;
    if (credentialAction === "clear") credentials = null;
    else if (credentialAction === "replace") {
      const object: Record<string, string> = {};
      if (userPass) {
        const username = String(data.get("credential_username") ?? "");
        if (username) object.username = username;
        const password = String(data.get("credential_password") ?? "");
        if (password) object.password = password;
      }
      if (protocol === "shadowsocks") {
        object.cipher = String(data.get("credential_cipher") ?? "");
        object.password = String(data.get("credential_password") ?? "");
      }
      if (uuidCredentials) {
        object.uuid = String(data.get("credential_uuid") ?? "");
        if (protocol === "vless") {
          const flow = String(data.get("credential_flow") ?? "");
          if (flow) object.flow = flow;
        }
      }
      if (protocol === "trojan") object.password = String(data.get("credential_password") ?? "");
      credentials = object;
    }
    const body =
      proxy?.source === "subscription"
        ? {
            name: String(data.get("name")),
            protocol,
            server: String(data.get("server")),
            port: Number(data.get("port")),
            enabled: data.has("enabled"),
          }
        : {
            name: String(data.get("name")),
            protocol,
            server: String(data.get("server")),
            port: Number(data.get("port")),
            transport,
            tls,
            enabled: data.has("enabled"),
            ...(credentials === undefined ? {} : { credentials }),
          };
    setPending(true);
    setError(undefined);
    try {
      // The plaintext lives only in FormData for the duration of this request.
      const request = proxy
        ? egressApi.update(proxy.id, body)
        : egressApi.create(body as Parameters<typeof egressApi.create>[0]);
      for (const input of form.querySelectorAll<HTMLInputElement>("input[type=password]"))
        input.value = "";
      const saved = await request;
      setHasCredentials(saved.has_credentials);
      setCredentialAction("keep");
      setDirty(false);
      await onSaved();
      onClose();
    } catch (failure) {
      setError(failure);
    } finally {
      setPending(false);
    }
  }

  return (
    <>
      <PageHeader
        title={proxy ? "编辑出站代理" : "创建出站代理"}
        description="出站代理由控制面写入 Xray；core 只得到内部 SOCKS5 端点、出站代理 ID 和有效启用状态。凭据只写不读，请求发出即清空输入。"
        actions={
          <Link className="button button-secondary rounded-xl" to="/system/proxy#profiles">
            返回添加的代理
          </Link>
        }
      />
      <form
        onSubmit={submit}
        onChange={() => setDirty(true)}
        className="surface-card flex flex-col gap-5 p-5"
      >
        <fieldset disabled={pending} className="flex flex-col gap-5">
          <section className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            <Field label="名称">
              <input
                className="input rounded-xl"
                name="name"
                required
                maxLength={128}
                defaultValue={proxy?.name}
                aria-invalid={fieldInvalid(error, "name")}
              />
            </Field>
            <Field label="协议" hint="只接受枚举协议；未知协议返回 422，不做降级猜测。">
              <Select
                name="protocol"
                label="协议"
                value={protocol}
                options={egressProtocols}
                onValueChange={(next) => {
                  const protocol = next as EgressProtocol;
                  setProtocol(protocol);
                  if (network === "xhttp" && protocol !== "vless") setNetwork("tcp");
                  setDirty(true);
                }}
              />
            </Field>
            <Field label="服务器" hint="代理服务器地址，可位于受控私网；只由管理员配置。">
              <input
                className="input rounded-xl"
                name="server"
                required
                maxLength={255}
                defaultValue={proxy?.server}
                aria-invalid={fieldInvalid(error, "server")}
              />
            </Field>
            <Field label="端口">
              <input
                className="input rounded-xl"
                name="port"
                type="number"
                required
                min={1}
                max={65535}
                step={1}
                defaultValue={proxy?.port}
                aria-invalid={fieldInvalid(error, "port")}
              />
            </Field>
            <div className="flex min-h-10 items-center gap-3">
              <span className="field-label">启用出站代理</span>
              <Switch
                checked={enabled}
                label="启用出站代理"
                onChange={(next) => {
                  setEnabled(next);
                  setDirty(true);
                }}
              />
              {enabled && <input type="hidden" name="enabled" value="on" />}
            </div>
          </section>

          <div className="grid gap-5 lg:grid-cols-2 lg:items-start">
            <section className="grid gap-5 sm:grid-cols-2" aria-label="传输选项">
              <div className="sm:col-span-2">
                <h3>传输</h3>
                <p className="muted">
                  只保存所选传输有意义的字段；切换传输后不再适用的字段会被丢弃。
                </p>
              </div>
              <Field label="传输网络">
                <Select
                  name="transport_network"
                  label="传输网络"
                  value={network}
                  options={availableNetworks}
                  onValueChange={(next) => {
                    setNetwork(next as EgressTransportNetwork);
                    setDirty(true);
                  }}
                />
              </Field>
              {hostApplicable && (
                <Field
                  label="Host / Authority"
                  hint="WS/HTTPUpgrade/XHTTP 的 Host，或 gRPC 的 authority。"
                >
                  <input
                    className="input rounded-xl"
                    name="transport_host"
                    maxLength={255}
                    defaultValue={proxy?.transport?.host}
                    aria-invalid={fieldInvalid(error, "transport.host")}
                  />
                </Field>
              )}
              {pathApplicable && (
                <Field label="Path" hint="仅 ws、httpupgrade 与 xhttp。">
                  <input
                    className="input rounded-xl"
                    name="transport_path"
                    maxLength={1024}
                    defaultValue={proxy?.transport?.path}
                    aria-invalid={fieldInvalid(error, "transport.path")}
                  />
                </Field>
              )}
              {serviceApplicable && (
                <Field label="gRPC Service Name" hint="仅 gRPC。">
                  <input
                    className="input rounded-xl"
                    name="transport_service_name"
                    maxLength={255}
                    defaultValue={proxy?.transport?.service_name}
                    aria-invalid={fieldInvalid(error, "transport.service_name")}
                  />
                </Field>
              )}
              {xhttpApplicable && (
                <>
                  <Field label="XHTTP 模式" hint="缺省 auto。">
                    <Select
                      label="XHTTP 模式"
                      value={xhttpMode}
                      options={egressXHTTPModes}
                      onValueChange={(next) => {
                        setXhttpMode(next as EgressXHTTPMode);
                        setDirty(true);
                      }}
                    />
                  </Field>
                  <div className="sm:col-span-2">
                    <Field
                      label="XHTTP Extra（JSON）"
                      hint="Xray SplitHTTP extra，例如 xmux 连接复用参数；只接受 JSON 对象。"
                    >
                      <textarea
                        className="input rounded-xl"
                        name="transport_extra"
                        rows={5}
                        defaultValue={
                          proxy?.transport?.extra
                            ? JSON.stringify(proxy.transport.extra, null, 2)
                            : ""
                        }
                        placeholder={'{"xmux":{"max-connections":0}}'}
                        aria-invalid={fieldInvalid(error, "transport.extra")}
                      />
                    </Field>
                  </div>
                </>
              )}
            </section>

            <section className="grid gap-5 sm:grid-cols-2" aria-label="TLS 选项">
              <div className="sm:col-span-2">
                <h3>TLS</h3>
                <p className="muted">
                  REALITY 支持 TCP、gRPC 与 XHTTP；要求 server_name 与 public_key，short_id 可选。
                </p>
              </div>
              <Field label="TLS 模式">
                <Select
                  name="tls_mode"
                  label="TLS 模式"
                  value={tlsMode}
                  options={egressTLSModes}
                  onValueChange={(next) => {
                    setTLSMode(next as EgressTLSMode);
                    setDirty(true);
                  }}
                />
              </Field>
              {tlsApplicable && (
                <Field label="Server Name（SNI）">
                  <input
                    className="input rounded-xl"
                    name="tls_server_name"
                    maxLength={255}
                    defaultValue={proxy?.tls?.server_name}
                    aria-invalid={fieldInvalid(error, "tls.server_name")}
                  />
                </Field>
              )}
              {(tlsMode === "tls" || (xhttpApplicable && realityApplicable)) && (
                <Field label="ALPN" hint="逗号分隔，例如 h2,http/1.1。">
                  <input
                    className="input rounded-xl"
                    name="tls_alpn"
                    defaultValue={(proxy?.tls?.alpn ?? []).join(",")}
                    aria-invalid={fieldInvalid(error, "tls.alpn")}
                  />
                </Field>
              )}
              {(tlsMode === "tls" || realityApplicable) && (
                <Field label="uTLS Fingerprint">
                  <input
                    className="input rounded-xl"
                    name="tls_fingerprint"
                    maxLength={64}
                    defaultValue={proxy?.tls?.fingerprint}
                    aria-invalid={fieldInvalid(error, "tls.fingerprint")}
                  />
                </Field>
              )}
              {realityApplicable && (
                <>
                  <Field label="REALITY Public Key" hint="base64url，无 padding，32 字节。">
                    <input
                      className="input rounded-xl"
                      name="tls_public_key"
                      defaultValue={proxy?.tls?.public_key}
                      aria-invalid={fieldInvalid(error, "tls.public_key")}
                    />
                  </Field>
                  <Field label="REALITY Short ID" hint="不超过 16 个十六进制字符。">
                    <input
                      className="input rounded-xl"
                      name="tls_short_id"
                      defaultValue={proxy?.tls?.short_id}
                      aria-invalid={fieldInvalid(error, "tls.short_id")}
                    />
                  </Field>
                  <Field label="REALITY SpiderX" hint="留空表示 /。">
                    <input
                      className="input rounded-xl"
                      name="tls_spider_x"
                      defaultValue={proxy?.tls?.spider_x}
                      aria-invalid={fieldInvalid(error, "tls.spider_x")}
                    />
                  </Field>
                </>
              )}
            </section>
          </div>
          <section className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3" aria-label="凭据">
            <div className="sm:col-span-2 lg:col-span-3">
              <h3>凭据</h3>
              <p className="muted">
                凭据使用 MASTER_KEY 加密保存；响应、日志与 core 配置都不出现明文。
                {proxy ? ` 已保存凭据：${hasCredentials ? "是" : "否"}。` : ""}
              </p>
            </div>
            {proxy && (
              <Field label="凭据操作" hint="保留现有凭据时不会发送 credentials 字段。">
                <Select
                  name="credential_action"
                  label="凭据操作"
                  value={credentialAction}
                  options={[
                    { value: "keep", label: "保留现有凭据" },
                    { value: "clear", label: "清除凭据" },
                    { value: "replace", label: "替换凭据" },
                  ]}
                  onValueChange={(next) => {
                    setCredentialAction(next as "keep" | "clear" | "replace");
                    setDirty(true);
                  }}
                />
              </Field>
            )}
            {credentialAction === "replace" && (
              <>
                {userPass && (
                  <>
                    <Field label="用户名" hint="用户名与密码必须同时设置。">
                      <input
                        className="input rounded-xl"
                        name="credential_username"
                        autoComplete="off"
                        aria-invalid={fieldInvalid(error, "credentials.username")}
                      />
                    </Field>
                    <Field label="密码">
                      <input
                        className="input rounded-xl"
                        type="password"
                        name="credential_password"
                        autoComplete="new-password"
                        aria-invalid={fieldInvalid(error, "credentials.password")}
                      />
                    </Field>
                  </>
                )}
                {protocol === "shadowsocks" && (
                  <>
                    <Field label="加密方式">
                      <Select
                        name="credential_cipher"
                        label="加密方式"
                        defaultValue="aes-256-gcm"
                        options={shadowCiphers.map((cipher) => ({
                          value: cipher,
                          label: cipher,
                        }))}
                        onValueChange={() => setDirty(true)}
                      />
                    </Field>
                    <Field label="密码">
                      <input
                        className="input rounded-xl"
                        type="password"
                        name="credential_password"
                        required
                        autoComplete="new-password"
                        aria-invalid={fieldInvalid(error, "credentials.password")}
                      />
                    </Field>
                  </>
                )}
                {uuidCredentials && (
                  <>
                    <Field label="UUID">
                      <input
                        className="input rounded-xl"
                        type="password"
                        name="credential_uuid"
                        required
                        autoComplete="new-password"
                        aria-invalid={fieldInvalid(error, "credentials.uuid")}
                      />
                    </Field>
                    {protocol === "vless" && (
                      <Field label="Flow" hint="xtls-rprx-vision 需要 TLS 或 REALITY。">
                        <Select
                          name="credential_flow"
                          label="Flow"
                          defaultValue=""
                          options={[
                            { value: "", label: "不使用 flow" },
                            { value: "xtls-rprx-vision", label: "xtls-rprx-vision" },
                            { value: "xtls-rprx-vision-udp443", label: "xtls-rprx-vision-udp443" },
                          ]}
                          onValueChange={() => setDirty(true)}
                        />
                      </Field>
                    )}
                  </>
                )}
                {protocol === "trojan" && (
                  <Field label="密码">
                    <input
                      className="input rounded-xl"
                      type="password"
                      name="credential_password"
                      required
                      autoComplete="new-password"
                      aria-invalid={fieldInvalid(error, "credentials.password")}
                    />
                  </Field>
                )}
              </>
            )}
          </section>
        </fieldset>
        <FieldFailure error={error} />
        <div className="dialog-actions">
          <Button className="rounded-xl" type="submit" disabled={pending}>
            {pending ? "保存中…" : "保存出站代理"}
          </Button>
        </div>
      </form>
      <ConfirmDialog
        title="放弃未保存修改？"
        description="离开后出站代理编辑页中的修改将丢失。"
        open={blocker.state === "blocked"}
        onOpenChange={(open) => {
          if (!open) blocker.reset?.();
        }}
        onConfirm={() => blocker.proceed?.()}
      />
    </>
  );
}

function EgressBackLink() {
  return (
    <Link className="button button-secondary rounded-xl" to="/system/proxy#profiles">
      返回添加的代理
    </Link>
  );
}

export function EgressProxyEditorPage() {
  const { proxy_id } = useParams();
  const navigate = useNavigate();
  const client = useQueryClient();
  const proxies = useQuery({
    queryKey: queryKeys.egressProxies,
    queryFn: ({ signal }) => egressApi.list(signal),
    enabled: Boolean(proxy_id),
  });
  const close = () => void navigate("/system/proxy#profiles", { replace: true });
  const refresh = async () => {
    await Promise.all([
      client.invalidateQueries({ queryKey: queryKeys.egressProxies }),
      client.invalidateQueries({ queryKey: queryKeys.upstreams }),
      client.invalidateQueries({ queryKey: queryKeys.proxySubscriptions }),
    ]);
  };
  if (!proxy_id) return <EgressProxyEditor proxy={null} onClose={close} onSaved={refresh} />;
  if (proxies.isPending) {
    return (
      <>
        <PageHeader title="编辑出站代理" actions={<EgressBackLink />} />
        <Spinner label="正在加载出站代理" />
      </>
    );
  }
  if (!proxies.data && proxies.isError) {
    return (
      <>
        <PageHeader title="编辑出站代理" actions={<EgressBackLink />} />
        <ErrorState
          message={errorMessage(proxies.error) ?? "出站代理加载失败"}
          onRetry={() => void proxies.refetch()}
        />
      </>
    );
  }
  const proxy = proxies.data?.find((row) => row.id === proxy_id);
  if (!proxy) {
    return (
      <>
        <PageHeader title="编辑出站代理" actions={<EgressBackLink />} />
        <ErrorState message="该出站代理不存在或已被删除。" />
      </>
    );
  }
  return <EgressProxyEditor key={proxy.id} proxy={proxy} onClose={close} onSaved={refresh} />;
}
