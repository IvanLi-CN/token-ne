import type { UseQueryResult } from "@tanstack/react-query";
import { Link } from "react-router";
import { ErrorState, Spinner } from "../../components/primitives";
import { SegmentedControl, SegmentedField } from "../../components/segmented";
import { Select } from "../../components/select";
import {
  compressionAlgorithmText,
  compressionLevelText,
  type EffectiveRequestCompression,
  requestCompressionAlgorithms,
} from "../../lib/compression";
import type { DataPlaneSettings } from "../cores/api";
import { errorMessage, Field } from "../models/management";
import type { EgressProxy, Upstream, UpstreamDraft, UpstreamTier, WireProtocol } from "./api";
import { egressAvailable, egressUnavailableReason } from "./egress";

const compressionAlgorithmChoices: Record<(typeof requestCompressionAlgorithms)[number], string> = {
  follow: "跟随",
  identity: "不压缩",
  gzip: "gzip",
  deflate: "deflate",
  zstd: "zstd",
};

export const timeouts = [
  ["connect_timeout_ms", "连接超时（ms）", 600000, 10000],
  ["first_byte_timeout_ms", "首字节超时（ms）", 3600000, 90000],
  ["idle_timeout_ms", "空闲超时（ms）", 3600000, 300000],
] as const;

const tierOptions: { value: UpstreamTier; label: string }[] = [
  { value: "primary", label: "主力" },
  { value: "standard", label: "普通" },
  { value: "last_resort", label: "兜底" },
  { value: "blocked", label: "禁入" },
  { value: "disabled", label: "关闭" },
];

export function UpstreamConnectionSection({
  upstream,
  draft,
  lockConnection,
  wireProtocol,
  onWireProtocolChange,
  tier,
  onTierChange,
  onConnectionChange,
}: {
  upstream: Upstream | null;
  draft?: UpstreamDraft;
  lockConnection: boolean;
  wireProtocol: WireProtocol | "";
  onWireProtocolChange: (next: WireProtocol | "") => void;
  tier: UpstreamTier;
  onTierChange: (next: UpstreamTier) => void;
  onConnectionChange: () => void;
}) {
  return (
    <section className="grid gap-5 sm:grid-cols-2">
      <Field label="名称">
        <input
          className="input rounded-xl"
          name="name"
          required
          maxLength={128}
          defaultValue={upstream?.name ?? draft?.name}
        />
      </Field>
      <Field label="类型">
        <input className="input rounded-xl" value="api_key" readOnly />
      </Field>
      <Field label="Base URL">
        <input
          className="input rounded-xl"
          type="url"
          name="base_url"
          required
          readOnly={lockConnection}
          defaultValue={upstream?.base_url ?? draft?.base_url}
          placeholder="https://api.example.com"
          onChange={onConnectionChange}
        />
      </Field>
      <input type="hidden" name="auth_style" value={upstream?.auth_style ?? "bearer"} readOnly />
      <Field
        label="上游线协议"
        hint="未声明时沿用下游端点协议；声明固定协议后由 core 转换请求、响应与 SSE。"
      >
        <Select
          name="wire_protocol"
          label="上游线协议"
          value={wireProtocol}
          options={[
            { value: "", label: "沿用下游（未声明）" },
            { value: "openai_chat_completions", label: "OpenAI Chat Completions" },
            { value: "openai_responses", label: "OpenAI Responses" },
          ]}
          onValueChange={(next) => onWireProtocolChange(next as WireProtocol | "")}
        />
      </Field>
      <Field
        label={upstream ? "替换 API Key" : "API Key"}
        hint={
          lockConnection
            ? "由 HUB Companion 注入并固定；保存时由 Companion 写入加密凭据。"
            : upstream
              ? "留空保留现有密钥；请求发出即清空输入。"
              : "请求发出即清空输入；失败时需要重新输入。"
        }
      >
        <input
          className="input rounded-xl"
          type="password"
          name="api_key"
          autoComplete="new-password"
          required={!upstream}
          readOnly={lockConnection}
          defaultValue={upstream ? undefined : draft?.api_key}
          onChange={onConnectionChange}
        />
      </Field>
      {upstream && (
        <Field label="现有密钥掩码">
          <input
            className="input rounded-xl"
            readOnly
            value={upstream.api_key_hint ?? "未返回掩码"}
          />
        </Field>
      )}
      <div className="field">
        <span>上游档位</span>
        <Select
          label="上游档位"
          value={tier}
          onValueChange={(next) => onTierChange(next as UpstreamTier)}
          options={tierOptions}
        />
        <small className="muted">
          主力优先，普通次之，兜底只在主力/普通不可用时进入；禁入保留目录同步但不参与路由；关闭停止批量目录同步。
        </small>
      </div>
    </section>
  );
}

export function UpstreamTimeoutsSection({ upstream }: { upstream: Upstream | null }) {
  return (
    <section className="grid gap-4 sm:grid-cols-3">
      {timeouts.map(([key, label, max, fallback]) => (
        <Field key={key} label={label}>
          <input
            className="input rounded-xl"
            type="number"
            name={key}
            min={100}
            max={max}
            step={1}
            defaultValue={upstream?.[key] ?? ""}
            placeholder={String(fallback)}
          />
        </Field>
      ))}
      <Field label="生图尝试上限" hint="只影响图像端点：同一上游的尝试上限，含首次；1 表示不重试。">
        <input
          className="input rounded-xl"
          type="number"
          name="image_max_attempts"
          min={1}
          max={10}
          step={1}
          defaultValue={upstream?.image_max_attempts ?? 1}
        />
      </Field>
    </section>
  );
}

export function UpstreamEgressSection({
  proxies,
  value,
  onChange,
}: {
  proxies: UseQueryResult<EgressProxy[]>;
  value: string;
  onChange: (next: string) => void;
}) {
  const selected = value ? proxies.data?.find((proxy) => proxy.id === value) : undefined;
  const unavailable = selected && !egressAvailable(selected) ? selected : undefined;
  return (
    <section className="grid gap-3" aria-label="出站代理选择">
      <div>
        <h3>出站代理</h3>
        <p className="muted">
          直连是默认值。选择出站代理后，该上游的请求、目录同步与测试都经它出站；代理不可用时上游没有候选，不会回退直连。
        </p>
      </div>
      {proxies.isPending ? (
        <Spinner label="正在加载出站代理" />
      ) : proxies.isError ? (
        <ErrorState
          message={errorMessage(proxies.error) ?? "出站代理加载失败"}
          onRetry={() => void proxies.refetch()}
        />
      ) : (
        <>
          <Field label="出站方式" hint="保存到不可用出站代理是允许的；该上游会保持无候选。">
            <Select
              name="egress_proxy_id"
              label="出站方式"
              value={value}
              options={[
                { value: "", label: "直连（不经过出站代理）" },
                ...(proxies.data ?? []).map((proxy) => ({
                  value: proxy.id,
                  label: `${proxy.name} · ${proxy.protocol} · ${proxy.source} · ${egressAvailable(proxy) ? "可用" : "不可用"}`,
                })),
              ]}
              onValueChange={onChange}
            />
          </Field>
          {unavailable && (
            <p role="status" className="text-sm text-[var(--warning)]">
              {`所选出站代理「${unavailable.name}」当前不可用（${egressUnavailableReason(unavailable)}）。保存仍然允许，但该上游保持无候选，不会回退直连。`}
            </p>
          )}
          <p className="muted text-sm">
            出站代理、批量导入与订阅计划在 <Link to="/system/proxy">系统 → 代理</Link> 管理。
          </p>
        </>
      )}
    </section>
  );
}

export function UpstreamCompressionSection({
  algorithm,
  onAlgorithmChange,
  defaults,
  effective,
}: {
  algorithm: string;
  onAlgorithmChange: (next: string) => void;
  defaults: UseQueryResult<DataPlaneSettings>;
  effective: EffectiveRequestCompression;
}) {
  return (
    <section className="grid gap-3" aria-label="请求压缩">
      <div>
        <h3>请求压缩</h3>
        <p className="muted">
          控制核心发往该上游的请求体编码；保存的是覆盖值，未覆盖时继承数据面全局默认。core 未声明{" "}
          <code>http_compression</code> 能力时保持 identity 行为。
        </p>
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <SegmentedField
          label="请求压缩算法"
          hint={
            algorithm
              ? "覆盖全局默认；follow 按下游实际编码跟随。"
              : `继承全局默认：${compressionAlgorithmText(defaults.data?.default_request_compression_algorithm)}`
          }
        >
          <SegmentedControl
            label="请求压缩算法"
            value={algorithm}
            options={[
              { value: "", label: "继承" },
              ...requestCompressionAlgorithms.map((value) => ({
                value,
                label: compressionAlgorithmChoices[value],
              })),
            ]}
            onChange={onAlgorithmChange}
          />
        </SegmentedField>
        <div className="field">
          <span className="text-[13px] font-medium">压缩级别</span>
          <p className="text-sm">{compressionLevelText(effective.level)}</p>
          <small className="muted">
            {`全局默认：${compressionLevelText(defaults.data?.default_request_compression_level)}；上游不可覆盖。`}
          </small>
        </div>
      </div>
      <p role="status" className="muted text-sm">
        {defaults.isPending ? (
          "当前有效策略：正在读取全局默认…"
        ) : (
          <>
            当前有效策略：
            {`${compressionAlgorithmText(effective.algorithm)} + ${compressionLevelText(effective.level)}`}
            {`（算法${effective.algorithmInherited ? "继承全局" : "上游覆盖"}，级别全局）。`}
            {defaults.isError &&
              (defaults.data === undefined
                ? ` 全局默认读取失败，级别按 balanced 展示${effective.algorithmInherited ? "，算法按 identity 展示" : ""}。`
                : " 全局默认刷新失败，以上为上次读取的值。")}
          </>
        )}
      </p>
    </section>
  );
}
