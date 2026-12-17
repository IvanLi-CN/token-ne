import type { UseQueryResult } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router";
import { MultiSelect } from "../../components/multi-select";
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
import type {
  EgressProxy,
  EgressSelection,
  ProviderCatalog,
  ProviderPreset,
  Upstream,
  UpstreamDraft,
  UpstreamTier,
  WireProtocol,
} from "./api";
import { egressAvailable, egressUnavailableReason } from "./egress";
import { tierOptions } from "./tier";

const compressionAlgorithmChoices: Record<(typeof requestCompressionAlgorithms)[number], string> = {
  follow: "跟随",
  identity: "不压缩",
  gzip: "gzip",
  deflate: "deflate",
  zstd: "zstd",
};

const egressSelectionChoices: { value: EgressSelection; label: string }[] = [
  { value: "sticky", label: "粘住" },
  { value: "lru", label: "最久未用" },
  { value: "load_balance", label: "按亲和分摊" },
];

export const timeouts = [
  ["connect_timeout_ms", "连接超时（ms）", 600000, 10000],
  ["first_byte_timeout_ms", "首字节超时（ms）", 3600000, 90000],
  ["idle_timeout_ms", "空闲超时（ms）", 3600000, 300000],
] as const;

/** 预设将写入的字段，用于选择器下方的摘要。 */
export function presetFieldSummary(preset: ProviderPreset): string[] {
  return [
    "Base URL",
    "认证方式",
    ...(preset.wire_protocol ? ["线协议"] : []),
    ...(preset.compatibility ? ["兼容覆盖"] : []),
  ];
}

export function UpstreamProviderSection({
  providers,
  value,
  onChange,
  disabled,
  preset,
  preservedFields,
}: {
  providers: UseQueryResult<ProviderCatalog>;
  value: string;
  onChange: (next: string) => void;
  disabled: boolean;
  preset?: ProviderPreset;
  /** 已编辑且不会被本次预设覆盖的字段。 */
  preservedFields: string[];
}) {
  const presets = providers.data?.data ?? [];
  // 目录还在加载时先不判定“未知”，避免已保存的已知预设短暂显示成未知。
  const catalogUnavailable = providers.isError;
  const unknown =
    providers.isSuccess && value !== "" && !presets.some((candidate) => candidate.id === value);
  const retainedUnavailable =
    catalogUnavailable && value !== "" && !presets.some((candidate) => candidate.id === value);
  const summary = preset ? presetFieldSummary(preset) : [];
  return (
    <section className="grid gap-3" aria-label="厂商预设">
      <div>
        <h3>厂商预设</h3>
        <p className="muted">
          选择厂商后立即把空值或未编辑字段填入预设；不会写入名称、API Key 或上游档位。
        </p>
      </div>
      <Field
        label="厂商预设"
        hint={
          providers.isPending
            ? "正在加载预设目录…"
            : providers.isError
              ? "预设目录读取失败；可以继续手动填写连接字段。"
              : "“自定义”不写入预设关联，也不修改任何字段值。"
        }
      >
        <Select
          name="provider_preset"
          label="厂商预设"
          value={value}
          disabled={disabled || providers.isPending}
          options={[
            ...presets.map((candidate) => ({ value: candidate.id, label: candidate.label })),
            ...(unknown ? [{ value, label: `未知预设（${value}）` }] : []),
            ...(retainedUnavailable ? [{ value, label: `目录不可用（${value}）` }] : []),
            { value: "", label: "自定义" },
          ]}
          onValueChange={onChange}
        />
      </Field>
      {preset && (
        <div className="grid gap-1 text-sm">
          <p>{`预设字段：${summary.join("、")}。`}</p>
          {preservedFields.length > 0 && (
            <p className="text-[var(--warning)]">
              {`已编辑字段不会被覆盖：${preservedFields.join("、")}。`}
            </p>
          )}
          {preset.required_capabilities && preset.required_capabilities.length > 0 && (
            <p className="muted">{`所需 core 能力：${preset.required_capabilities.join("、")}`}</p>
          )}
          {preset.docs_url && (
            <a
              href={preset.docs_url}
              target="_blank"
              rel="nofollow noopener noreferrer"
              className="underline"
            >
              厂商文档
            </a>
          )}
        </div>
      )}
      {unknown && (
        <p role="status" className="text-sm text-[var(--warning)]">
          {`当前关联的预设「${value}」不在目录中；保留全部具体字段，重新选择预设或“自定义”才会改变关联。`}
        </p>
      )}
    </section>
  );
}

export function UpstreamCompatibilitySection({
  value,
  onChange,
  error,
}: {
  value: string;
  onChange: (next: string) => void;
  error?: string;
}) {
  const capabilities = compatibilityCapabilities(value);
  return (
    <>
      <details className="rounded-xl border border-[var(--border)] px-4 py-3">
        <summary className="cursor-pointer text-sm font-medium">高级：兼容覆盖（JSON）</summary>
        <p className="muted mt-1 text-sm">
          端点路径、请求头、请求体默认值、重写操作和会话头；留空表示不覆盖。预设会填入同一字段，已编辑的内容不会被覆盖。
        </p>
        <div className="mt-3">
          <Field label="兼容覆盖（JSON）" hint="只接受 JSON 对象；保存前会先校验。">
            <textarea
              className="input min-h-40 rounded-xl font-mono text-xs"
              name="compatibility"
              rows={8}
              value={value}
              aria-invalid={Boolean(error)}
              placeholder={'{"request_headers":{"X-Title":"token-ne"}}'}
              onChange={(event) => onChange(event.target.value)}
            />
          </Field>
        </div>
      </details>
      {capabilities.length > 0 && (
        <p className="muted text-sm">{`所需 core 能力：${capabilities.join("、")}`}</p>
      )}
      {error && (
        <p role="alert" className="field-error mt-2">
          {error}
        </p>
      )}
    </>
  );
}

/** 从编辑器里的兼容覆盖 JSON 推导所需 capability；解析失败时不提示。 */
function compatibilityCapabilities(value: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  const compatibility = parsed as Record<string, unknown>;
  const out: string[] = [];
  if (hasEntries(compatibility.endpoint_paths)) out.push("upstream_endpoint_paths");
  if (hasEntries(compatibility.request_headers)) out.push("upstream_request_headers");
  if (hasEntries(compatibility.body_defaults)) out.push("upstream_body_defaults");
  if (hasEntries(compatibility.rewrite_ops) || compatibility.transform_options)
    out.push("upstream_rewrite_ops");
  if (compatibility.session_header) out.push("upstream_session_header");
  return out;
}

function hasEntries(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  return Boolean(value && typeof value === "object" && Object.keys(value).length > 0);
}

export function UpstreamConnectionSection({
  upstream,
  draft,
  lockConnection,
  baseUrl,
  onBaseUrlChange,
  replaceBaseUrl,
  replaceNote,
  authStyle,
  wireProtocol,
  onWireProtocolChange,
  tier,
  onTierChange,
  onConnectionChange,
}: {
  upstream: Upstream | null;
  draft?: UpstreamDraft;
  lockConnection: boolean;
  baseUrl: string;
  onBaseUrlChange: (next: string) => void;
  /** 仅在预设选中、未锁定且地址与预设不同时传入。 */
  replaceBaseUrl?: () => void;
  replaceNote: string;
  authStyle: "bearer" | "api_key";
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
      <div className="grid gap-1">
        <Field
          label="Base URL"
          action={
            replaceBaseUrl ? (
              <button
                type="button"
                className="shrink-0 text-sm font-medium text-[var(--accent)] underline-offset-4 hover:underline"
                onClick={replaceBaseUrl}
              >
                替换为预设
              </button>
            ) : undefined
          }
        >
          <input
            className="input min-w-0 flex-1 rounded-xl"
            type="url"
            name="base_url"
            required
            readOnly={lockConnection}
            value={baseUrl}
            placeholder="https://api.example.com"
            onChange={(event) => {
              onBaseUrlChange(event.target.value);
              onConnectionChange();
            }}
          />
        </Field>
        <p role="status" aria-live="polite" className="muted text-xs">
          {replaceNote}
        </p>
        {baseUrl.trim().toLowerCase().startsWith("http://") && (
          <p role="status" className="text-xs text-[var(--warning)]">
            HTTP 明文连接会把 API Key 和请求内容暴露给链路上的观察者；只在受信任的网络中使用。
            若保存被拒绝，请在系统设置 → 上游连接中开启「允许 HTTP 与私网上游」。
          </p>
        )}
      </div>
      <input type="hidden" name="auth_style" value={authStyle} readOnly />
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
      <SegmentedField
        label="上游档位"
        hint="主力优先，普通次之，兜底只在主力/普通不可用时进入；禁入保留目录同步但不参与路由；关闭停止批量目录同步。"
      >
        <SegmentedControl
          label="上游档位"
          value={tier}
          options={tierOptions}
          onChange={(next) => onTierChange(next as UpstreamTier)}
        />
      </SegmentedField>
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
  selection,
  onChange,
  onSelectionChange,
}: {
  proxies: UseQueryResult<EgressProxy[]>;
  value: string[];
  selection: EgressSelection;
  onChange: (next: string[]) => void;
  onSelectionChange: (next: EgressSelection) => void;
}) {
  const [query, setQuery] = useState("");
  const rows = proxies.data ?? [];
  const members = value
    .map((id) => rows.find((proxy) => proxy.id === id))
    .filter((proxy): proxy is EgressProxy => proxy !== undefined);
  const unavailable = members.filter((proxy) => !egressAvailable(proxy));
  // 退役成员不再出现在列表里，但连接行还保留着：必须让管理员看见它并
  // 知道该成员已不再承接请求，而不是把它当成未知 id。
  const missing = value.filter((id) => !rows.some((proxy) => proxy.id === id));
  const allUnavailable = value.length > 0 && unavailable.length + missing.length >= value.length;
  return (
    <section className="grid gap-3" aria-label="出站代理池选择">
      <div>
        <h3>出站代理池</h3>
        <p className="muted">
          直连是默认值。池里只有一个成员时所有请求都经它出站；多个成员按策略挑一个，成员不可用只让该成员退出选择窗口，绝不回退直连。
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
          <Field
            label="出站代理池"
            hint="留空表示直连。保存不可用成员是允许的；成员全部不可用时该上游保持无候选。"
          >
            <MultiSelect
              label="出站代理池"
              options={rows.map((proxy) => ({
                value: proxy.id,
                label: proxy.name,
                note: `${proxy.protocol} · ${proxy.source} · ${egressAvailable(proxy) ? "可用" : "不可用"}`,
              }))}
              selected={value}
              onToggle={(id) =>
                onChange(value.includes(id) ? value.filter((row) => row !== id) : [...value, id])
              }
              query={query}
              onQueryChange={setQuery}
              placeholder="直连（不经过出站代理）"
            />
          </Field>
          <SegmentedField
            label="成员选择"
            hint="sticky 与 lru 以上游为作用域，load_balance 按会话亲和键分摊；池为空时策略没有意义。"
          >
            <SegmentedControl
              label="成员选择"
              value={selection}
              options={egressSelectionChoices}
              disabled={value.length === 0}
              onChange={(next) => onSelectionChange(next as EgressSelection)}
            />
          </SegmentedField>
          {unavailable.length > 0 && (
            <p role="status" className="text-sm text-[var(--warning)]">
              {`成员 ${unavailable.map((proxy) => `「${proxy.name}」`).join("、")} 当前不可用（${unavailable.map(egressUnavailableReason).join("；")}）。${
                allUnavailable ? "" : "保存仍然允许，但只有其余成员承接请求。"
              }`}
            </p>
          )}
          {missing.length > 0 && (
            <p role="status" className="text-sm text-[var(--warning)]">
              {`成员 ${missing.map((id) => `「${id}」`).join("、")} 已退役或不存在，绑定保留但不再承接请求。`}
            </p>
          )}
          {(unavailable.length > 0 || missing.length > 0) && allUnavailable && (
            <p role="status" className="text-sm text-[var(--warning)]">
              该上游因此没有候选，不会回退直连。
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
