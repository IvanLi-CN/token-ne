import { fieldInvalid } from "../../components/field-errors";
import { Switch } from "../../components/primitives";
import { Select } from "../../components/select";
import { Field } from "../models/management";
import type {
  EgressProtocol,
  EgressProxy,
  EgressTLSMode,
  EgressTransportNetwork,
  EgressXHTTPMode,
} from "./api";
import type { EgressCredentialAction } from "./egress-body";
import {
  egressNetworks,
  egressProtocols,
  egressTLSModes,
  egressXHTTPModes,
  shadowCiphers,
} from "./egress-options";

export interface EgressEditorFieldsProps {
  proxy: EgressProxy | null;
  error: unknown;
  pending: boolean;
  protocol: EgressProtocol;
  setProtocol: (next: EgressProtocol) => void;
  network: EgressTransportNetwork;
  setNetwork: (next: EgressTransportNetwork) => void;
  xhttpMode: EgressXHTTPMode;
  setXhttpMode: (next: EgressXHTTPMode) => void;
  tlsMode: EgressTLSMode;
  setTLSMode: (next: EgressTLSMode) => void;
  credentialAction: EgressCredentialAction;
  setCredentialAction: (next: EgressCredentialAction) => void;
  hasCredentials: boolean;
  enabled: boolean;
  setEnabled: (next: boolean) => void;
  setDirty: (next: boolean) => void;
}

function ConnectionSection({
  proxy,
  error,
  protocol,
  setProtocol,
  network,
  setNetwork,
  enabled,
  setEnabled,
  setDirty,
}: EgressEditorFieldsProps) {
  return (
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
  );
}

function TransportSection({
  proxy,
  error,
  protocol,
  network,
  setNetwork,
  xhttpMode,
  setXhttpMode,
  setDirty,
}: EgressEditorFieldsProps) {
  const hostApplicable =
    network === "ws" || network === "httpupgrade" || network === "grpc" || network === "xhttp";
  const pathApplicable = network === "ws" || network === "httpupgrade" || network === "xhttp";
  const serviceApplicable = network === "grpc";
  const xhttpApplicable = network === "xhttp";
  // XHTTP 只对 VLESS 开放；切换协议时把不再合法的传输退回 TCP。
  const availableNetworks = egressNetworks.filter(
    (option) => option.value !== "xhttp" || protocol === "vless",
  );
  return (
    <section className="grid gap-5 sm:grid-cols-2" aria-label="传输选项">
      <div className="sm:col-span-2">
        <h3>传输</h3>
        <p className="muted">只保存所选传输有意义的字段；切换传输后不再适用的字段会被丢弃。</p>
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
        <Field label="Host / Authority" hint="WS/HTTPUpgrade/XHTTP 的 Host，或 gRPC 的 authority。">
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
                  proxy?.transport?.extra ? JSON.stringify(proxy.transport.extra, null, 2) : ""
                }
                placeholder={'{"xmux":{"max-connections":0}}'}
                aria-invalid={fieldInvalid(error, "transport.extra")}
              />
            </Field>
          </div>
        </>
      )}
    </section>
  );
}

function TLSSection({
  proxy,
  error,
  network,
  tlsMode,
  setTLSMode,
  setDirty,
}: EgressEditorFieldsProps) {
  const xhttpApplicable = network === "xhttp";
  const tlsApplicable = tlsMode !== "none";
  const realityApplicable = tlsMode === "reality";
  return (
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
  );
}

function CredentialsSection({
  proxy,
  error,
  protocol,
  credentialAction,
  setCredentialAction,
  hasCredentials,
  setDirty,
}: EgressEditorFieldsProps) {
  const userPass = protocol === "http" || protocol === "socks5";
  const uuidCredentials = protocol === "vmess" || protocol === "vless";
  return (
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
              setCredentialAction(next as EgressCredentialAction);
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
  );
}

export function EgressEditorFields(props: EgressEditorFieldsProps) {
  return (
    <fieldset disabled={props.pending} className="flex flex-col gap-5">
      <ConnectionSection {...props} />
      <div className="grid gap-5 lg:grid-cols-2 lg:items-start">
        <TransportSection {...props} />
        <TLSSection {...props} />
      </div>
      <CredentialsSection {...props} />
    </fieldset>
  );
}
