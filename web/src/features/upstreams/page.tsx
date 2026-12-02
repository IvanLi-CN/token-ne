import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, Loader2 } from "lucide-react";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link, useLocation, useMatch, useNavigate } from "react-router";
import type { Column } from "../../components/data-table";
import { FieldFailure } from "../../components/field-errors";
import {
  Button,
  ErrorState,
  PageTitle,
  Spinner,
  StatusBadge,
  Switch,
} from "../../components/primitives";
import { SegmentedControl, SegmentedField } from "../../components/segmented";
import { Select } from "../../components/select";
import { Tooltip } from "../../components/tooltip";
import { ApiError, type CatalogSyncBatchItem, catalogApi } from "../../lib/api";
import {
  compressionAlgorithmText,
  compressionLevelText,
  effectiveRequestCompression,
  requestCompressionAlgorithmOf,
  requestCompressionAlgorithms,
} from "../../lib/compression";
import { formatTime } from "../../lib/format";
import { queryKeys } from "../../lib/query-client";
import { coresApi } from "../cores/api";
import { modelsApi } from "../models/api";
import {
  ActionGroup,
  DangerAction,
  Editor,
  errorMessage,
  Field,
  FormError,
} from "../models/management";
import { ManagementTable } from "../models/management-table";
import { ModelRouteScopePanel } from "../models/routes";
import {
  type Capability,
  egressApi,
  type TestResult,
  type Upstream,
  type UpstreamDraft,
  type UpstreamInput,
  type UpstreamUpdate,
  upstreamsApi,
  type WireProtocol,
} from "./api";

import {
  BindingEditor,
  bindingConflicts,
  flashBindingRow,
  type ModelFetchState,
} from "./binding-editor";
import { UpstreamCatalogDialog } from "./catalog";
import { egressAvailable, egressUnavailableReason, upstreamEgressLabel } from "./egress";

const HUB_COMPANION_ORIGIN = "https://hub.linux.do";
const HUB_HANDOFF_PARAM = "hub_handoff";

interface HubHandoffPrefill {
  name: string;
  base_url: string;
  api_key: string;
  capabilities: Capability[];
  candidates: string[];
}

interface HubHandoffSubmit {
  name: string;
  base_url: string;
  enabled: boolean;
  models: Capability[];
  wire_protocol: WireProtocol | null;
  request_compression_algorithm?: UpstreamInput["request_compression_algorithm"];
  egress_proxy_id: string | null;
  connect_timeout_ms?: number;
  first_byte_timeout_ms?: number;
  idle_timeout_ms?: number;
}

function asHandoffRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asHandoffCapability(value: unknown): value is Capability {
  const record = asHandoffRecord(value);
  return Boolean(
    record &&
      typeof record.upstream_model_id === "string" &&
      typeof record.model_id === "string" &&
      typeof record.enabled === "boolean",
  );
}

const compressionAlgorithmChoices: Record<(typeof requestCompressionAlgorithms)[number], string> = {
  follow: "跟随",
  identity: "不压缩",
  gzip: "gzip",
  deflate: "deflate",
  zstd: "zstd",
};

const timeouts = [
  ["connect_timeout_ms", "连接超时（ms）", 600000, 10000],
  ["first_byte_timeout_ms", "首字节超时（ms）", 3600000, 90000],
  ["idle_timeout_ms", "空闲超时（ms）", 3600000, 300000],
] as const;
function editable(upstream: Upstream): UpstreamUpdate {
  return {
    name: upstream.name,
    kind: upstream.kind,
    base_url: upstream.base_url,
    auth_style: upstream.auth_style,
    wire_protocol: upstream.wire_protocol ?? null,
    enabled: upstream.enabled,
    egress_proxy_id: upstream.egress_proxy_id ?? null,
    request_compression_algorithm: upstream.request_compression_algorithm ?? null,
    models: upstream.models,
    capabilities_revision: upstream.capabilities_revision,
    ...Object.fromEntries(
      timeouts.filter(([key]) => upstream[key] !== undefined).map(([key]) => [key, upstream[key]]),
    ),
  };
}

function upstreamSource(upstream: Upstream): {
  label: string;
  tone: "neutral" | "success" | "warning";
  detail?: string;
} {
  switch (upstream.source?.type) {
    case "hub_companion":
      return {
        label: "HUB Companion",
        tone: "success",
        detail: upstream.source.hub_key_name ?? upstream.source.hub_key_id,
      };
    case "system_api_key":
      return {
        label: "系统 API Key",
        tone: "warning",
        detail: upstream.source.system_api_key_name,
      };
    default:
      return { label: "手动", tone: "neutral" };
  }
}

function UpstreamEditor({
  upstream,
  draft,
  initialCapabilities,
  initialFetch,
  onSubmitOverride,
  lockConnection = false,
  onClose,
  onSaved,
}: {
  upstream: Upstream | null;
  draft?: UpstreamDraft;
  initialCapabilities?: readonly Capability[];
  initialFetch?: ModelFetchState;
  onSubmitOverride?: (body: UpstreamInput & { api_key: string }) => Promise<void>;
  lockConnection?: boolean;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const models = useQuery({
    queryKey: queryKeys.models,
    queryFn: ({ signal }) => modelsApi.list(signal),
  });
  // 直连是默认值；选中出站代理后保存提交 egress_proxy_id。
  const [egressProxyId, setEgressProxyId] = useState(upstream?.egress_proxy_id ?? "");
  const [wireProtocol, setWireProtocol] = useState<WireProtocol | "">(
    upstream?.wire_protocol ?? "",
  );
  const egressProxies = useQuery({
    queryKey: queryKeys.egressProxies,
    queryFn: ({ signal }) => egressApi.list(signal),
  });
  // 空字符串表示继承；保存时映射回 null。
  const [requestCompression, setRequestCompression] = useState(() => ({
    algorithm: requestCompressionAlgorithmOf(upstream?.request_compression_algorithm) ?? "",
  }));
  const compressionDefaults = useQuery({
    queryKey: queryKeys.dataPlane,
    queryFn: ({ signal }) => coresApi.dataPlane(signal),
  });
  const effectiveCompression = effectiveRequestCompression(
    {
      request_compression_algorithm: requestCompressionAlgorithmOf(requestCompression.algorithm),
    },
    compressionDefaults.data,
  );
  const [capabilities, setCapabilities] = useState<Capability[]>(() => [
    ...(upstream?.models ?? initialCapabilities ?? []),
  ]);
  const [dirty, setDirty] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>();
  const [revision, setRevision] = useState(upstream?.capabilities_revision);
  const [state, setState] = useState({ enabled: upstream?.enabled ?? true });
  const [reloadNote, setReloadNote] = useState("");
  const [leaving, setLeaving] = useState(false);
  // Clear dirty before the route change so the Editor's blocker does not ask a
  // second time after its own discard confirmation.
  useEffect(() => {
    if (leaving) onClose();
  }, [leaving, onClose]);
  function closeEditor() {
    setDirty(false);
    setLeaving(true);
  }
  // The upstream's own `GET /v1/models` result, held only for this dialog.
  const [fetchState, setFetchState] = useState<ModelFetchState>(initialFetch ?? { status: "idle" });
  // Field errors the save returned, keyed by binding row index.
  const [rowErrors, setRowErrors] = useState<
    ReadonlyMap<number, { short: string; detail: string }>
  >(new Map());
  // What the failed save already changed, so a half-applied save is never silent.
  const [saveFailure, setSaveFailure] = useState<{ note: string; created: string[] } | null>(null);
  const [toast, setToast] = useState<{ tone: "loading" | "success"; message: string } | null>(null);
  useEffect(() => {
    if (!toast || toast.tone === "loading") return;
    const timer = setTimeout(() => setToast(null), 4000);
    return () => clearTimeout(timer);
  }, [toast]);
  // The draft is the only form this handler may read; never search the document
  // for a form, or a future sibling form silently swallows the request.
  const formRef = useRef<HTMLFormElement>(null);
  // Bumping this on every input edit makes an in-flight answer stale, so a
  // response for the old address cannot populate the new one.
  const fetchRequest = useRef(0);
  function invalidateFetch() {
    fetchRequest.current += 1;
    setFetchState({ status: "idle" });
    setToast(null);
  }
  async function fetchUpstreamModels(form: HTMLFormElement) {
    const data = new FormData(form);
    const base = String(data.get("base_url") ?? "").trim();
    if (!base) {
      setFetchState({ status: "error", message: "请先填写 Base URL，再获取模型列表。" });
      setToast(null);
      (form.elements.namedItem("base_url") as HTMLInputElement | null)?.focus();
      return;
    }
    const request = ++fetchRequest.current;
    setFetchState({ status: "loading" });
    setToast({ tone: "loading", message: "正在获取模型列表…" });
    try {
      const result = await upstreamsApi.fetchModels({
        base_url: base,
        auth_style: data.get("auth_style") === "api_key" ? "api_key" : "bearer",
        api_key: String(data.get("api_key") ?? "") || null,
        // 密钥只写不读，编辑态的输入框恒为空；带上 upstream_id 让服务端复用已保存的密钥。
        ...(upstream ? { upstream_id: upstream.id } : {}),
      });
      if (request !== fetchRequest.current) return;
      setFetchState({ status: "success", models: result.data, at: Date.now() });
      setToast({ tone: "success", message: `获取成功，共 ${result.data.length} 个模型` });
    } catch (failure) {
      if (request !== fetchRequest.current) return;
      setFetchState({
        status: "error",
        message: errorMessage(failure) ?? "获取模型列表失败。",
      });
      setToast(null);
    }
  }
  async function reloadCapabilities() {
    if (!upstream) return;
    try {
      const latest = await upstreamsApi.get(upstream.id);
      const previous = new Set(capabilities.map((row) => row.upstream_model_id));
      const next = new Set(latest.models.map((row) => row.upstream_model_id));
      const added = [...next].filter((name) => !previous.has(name));
      const removed = [...previous].filter((name) => !next.has(name));
      setCapabilities(latest.models);
      setRevision(latest.capabilities_revision);
      setError(undefined);
      setDirty(true);
      setReloadNote(
        `已重新加载最新能力：新增 ${added.join("、") || "无"}；移除 ${removed.join("、") || "无"}。请检查差异后重新保存。`,
      );
    } catch (failure) {
      setError(failure);
    }
  }
  /** Every upstream model needs its system model; the first gap is named. */
  function incompleteRow(): string | undefined {
    const broken = capabilities.find((row) => !row.model_id);
    return broken
      ? `「${broken.upstream_model_id}」还没有选系统模型，请先在上面的绑定里补上。`
      : undefined;
  }
  /**
   * The store reports binding failures as `models[i].field`; the drawer renders
   * them on row i so the rejection points at the row the owner can fix.
   */
  function rowErrorsFrom(failure: unknown): Map<number, { short: string; detail: string }> {
    const located = new Map<number, { short: string; detail: string }>();
    if (!(failure instanceof ApiError)) return located;
    for (const item of failure.details) {
      const match = /^models\[(\d+)\]\.(model_id|upstream_model_id)$/.exec(item.path);
      if (!match) continue;
      const index = Number(match[1]);
      const field = match[2] === "model_id" ? "系统模型 ID" : "上游模型 ID";
      const reason = /unique/i.test(item.reason) ? "重复" : item.reason;
      located.set(index, { short: `${field} ${reason}`, detail: `${item.path}：${item.reason}` });
    }
    return located;
  }
  /** System models typed into the form that the preset list does not hold yet. */
  function newSystemModels(): string[] {
    const known = new Set(models.data?.map((model) => model.model_id));
    return [
      ...new Set(
        capabilities
          .map((row) => row.model_id)
          .filter((modelId) => modelId !== "" && !known.has(modelId)),
      ),
    ];
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    setRowErrors(new Map());
    setSaveFailure(null);
    const incomplete = incompleteRow();
    if (incomplete) {
      setError(new Error(incomplete));
      return;
    }
    // The store allows each of the two names once per upstream; catching it here
    // keeps the error next to the rows instead of returning from the server.
    const conflicts = bindingConflicts(capabilities);
    if (conflicts.length > 0) {
      setError(new Error("绑定冲突：请先修正标红行。"));
      flashBindingRow(conflicts[0].index);
      return;
    }
    const form = event.currentTarget;
    const data = new FormData(form);
    const body: UpstreamUpdate = {
      name: String(data.get("name")),
      kind: "api_key",
      base_url: String(data.get("base_url")),
      auth_style: data.get("auth_style") === "api_key" ? "api_key" : "bearer",
      wire_protocol: wireProtocol || null,
      enabled: state.enabled,
      egress_proxy_id: egressProxyId || null,
      request_compression_algorithm: requestCompressionAlgorithmOf(requestCompression.algorithm),
      models: capabilities,
      capabilities_revision: revision,
      ...Object.fromEntries(
        timeouts
          .filter(([key]) => data.get(key) !== "")
          .map(([key]) => [key, Number(data.get(key))]),
      ),
    };
    setPending(true);
    setError(undefined);
    try {
      // Secret stays in the password input and this request only, never in React/query state.
      const secret = String(data.get("api_key")) || null;
      const request = () => {
        return upstream
          ? upstreamsApi.update(upstream.id, { ...body, api_key: secret })
          : upstreamsApi.create({ ...body, api_key: secret ?? "" });
      };
      const input = form.elements.namedItem("api_key") as HTMLInputElement;
      input.value = "";
      // A typed system model that is still unknown by the time the request goes
      // out becomes a new, switched-off preset.
      const unknown = newSystemModels().filter(
        (modelId) => !(models.data ?? []).some((model) => model.model_id === modelId),
      );
      const created: string[] = [];
      try {
        for (const modelId of unknown) {
          try {
            await modelsApi.create({
              model_id: modelId,
              enabled: false,
              shutdown_date: null,
              billing: {
                input_usd_per_mtok: null,
                cached_input_usd_per_mtok: null,
                output_usd_per_mtok: null,
              },
            });
            created.push(modelId);
          } catch (failure) {
            // A concurrent or earlier attempt already created it: present, not
            // a failure, and the retry must not collide on the primary key.
            if (failure instanceof ApiError && failure.status === 409) continue;
            throw failure;
          }
        }
      } catch (failure) {
        // Refresh so a retry only creates the remainder, then surface the real
        // server error instead of a self-invented message.
        await models.refetch();
        setSaveFailure({ note: "系统模型创建失败，上游未保存。", created });
        throw failure;
      }
      try {
        if (onSubmitOverride) {
          await onSubmitOverride({ ...body, api_key: secret ?? "" });
        } else {
          await request();
        }
      } catch (failure) {
        // The models above exist even though the upstream was rejected; keep the
        // client list in sync so the retry does not create them again.
        if (created.length > 0) await models.refetch();
        setSaveFailure({
          note:
            created.length > 0
              ? "上游未保存；下列停用系统模型已创建，可在 Models 里启用或删除："
              : "上游未保存。",
          created,
        });
        const located = rowErrorsFrom(failure);
        setRowErrors(located);
        const first = [...located.keys()][0];
        if (first !== undefined) flashBindingRow(first);
        throw failure;
      }
      setDirty(false);
      setSaveFailure(null);
      await onSaved();
      closeEditor();
    } catch (failure) {
      setError(failure);
    } finally {
      setPending(false);
    }
  }
  return (
    <>
      <Editor
        drawer
        title={upstream ? "编辑上游" : "创建上游"}
        description="API Key 只写不读；保存时整体替换下面的列表。"
        onClose={closeEditor}
        pending={pending}
        dirty={dirty}
      >
        <form
          ref={formRef}
          onSubmit={submit}
          onChange={() => setDirty(true)}
          className="flex flex-col gap-6"
        >
          <fieldset disabled={pending} className="flex flex-col gap-6">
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
                  onChange={invalidateFetch}
                />
              </Field>
              <input
                type="hidden"
                name="auth_style"
                value={upstream?.auth_style ?? "bearer"}
                readOnly
              />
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
                  onValueChange={(next) => {
                    setWireProtocol(next as WireProtocol | "");
                    setDirty(true);
                  }}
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
                  onChange={invalidateFetch}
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
                <span>启用上游</span>
                <input type="hidden" name="enabled" value={state.enabled ? "on" : ""} readOnly />
                <Switch
                  checked={state.enabled}
                  label="启用上游"
                  onChange={(next: boolean) => setState({ enabled: next })}
                />
              </div>
            </section>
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
            </section>
            <section className="grid gap-3" aria-label="出站代理选择">
              <div>
                <h3>出站代理</h3>
                <p className="muted">
                  直连是默认值。选择出站代理后，该上游的请求、目录同步与测试都经它出站；代理不可用时上游没有候选，不会回退直连。
                </p>
              </div>
              {egressProxies.isPending ? (
                <Spinner label="正在加载出站代理" />
              ) : egressProxies.isError ? (
                <ErrorState
                  message={errorMessage(egressProxies.error) ?? "出站代理加载失败"}
                  onRetry={() => void egressProxies.refetch()}
                />
              ) : (
                <>
                  <Field label="出站方式" hint="保存到不可用出站代理是允许的；该上游会保持无候选。">
                    <Select
                      name="egress_proxy_id"
                      label="出站方式"
                      value={egressProxyId}
                      options={[
                        { value: "", label: "直连（不经过出站代理）" },
                        ...(egressProxies.data ?? []).map((proxy) => ({
                          value: proxy.id,
                          label: `${proxy.name} · ${proxy.protocol} · ${proxy.source} · ${egressAvailable(proxy) ? "可用" : "不可用"}`,
                        })),
                      ]}
                      onValueChange={(next) => {
                        setEgressProxyId(next);
                        setDirty(true);
                      }}
                    />
                  </Field>
                  {(() => {
                    const selected = egressProxyId
                      ? egressProxies.data?.find((proxy) => proxy.id === egressProxyId)
                      : undefined;
                    if (!selected || egressAvailable(selected)) return null;
                    return (
                      <p role="status" className="text-sm text-[var(--warning)]">
                        {`所选出站代理「${selected.name}」当前不可用（${egressUnavailableReason(selected)}）。保存仍然允许，但该上游保持无候选，不会回退直连。`}
                      </p>
                    );
                  })()}
                  <p className="muted text-sm">
                    出站代理、批量导入与订阅计划在 <Link to="/system/proxy">系统 → 代理</Link>{" "}
                    管理。
                  </p>
                </>
              )}
            </section>
            <section className="grid gap-3" aria-label="请求压缩">
              <div>
                <h3>请求压缩</h3>
                <p className="muted">
                  控制核心发往该上游的请求体编码；保存的是覆盖值，未覆盖时继承数据面全局默认。core
                  未声明 <code>http_compression</code> 能力时保持 identity 行为。
                </p>
              </div>
              <div className="grid gap-4 sm:grid-cols-2">
                <SegmentedField
                  label="请求压缩算法"
                  hint={
                    requestCompression.algorithm
                      ? "覆盖全局默认；follow 按下游实际编码跟随。"
                      : `继承全局默认：${compressionAlgorithmText(compressionDefaults.data?.default_request_compression_algorithm)}`
                  }
                >
                  <SegmentedControl
                    label="请求压缩算法"
                    value={requestCompression.algorithm}
                    options={[
                      { value: "", label: "继承" },
                      ...requestCompressionAlgorithms.map((value) => ({
                        value,
                        label: compressionAlgorithmChoices[value],
                      })),
                    ]}
                    onChange={(next) => {
                      setRequestCompression((current) => ({ ...current, algorithm: next }));
                      setDirty(true);
                    }}
                  />
                </SegmentedField>
                <div className="field">
                  <span className="text-[13px] font-medium">压缩级别</span>
                  <p className="text-sm">{compressionLevelText(effectiveCompression.level)}</p>
                  <small className="muted">
                    {`全局默认：${compressionLevelText(compressionDefaults.data?.default_request_compression_level)}；上游不可覆盖。`}
                  </small>
                </div>
              </div>
              <p role="status" className="muted text-sm">
                {compressionDefaults.isPending ? (
                  "当前有效策略：正在读取全局默认…"
                ) : (
                  <>
                    当前有效策略：
                    {`${compressionAlgorithmText(effectiveCompression.algorithm)} + ${compressionLevelText(effectiveCompression.level)}`}
                    {`（算法${effectiveCompression.algorithmInherited ? "继承全局" : "上游覆盖"}，级别全局）。`}
                    {compressionDefaults.isError &&
                      (compressionDefaults.data === undefined
                        ? ` 全局默认读取失败，级别按 balanced 展示${effectiveCompression.algorithmInherited ? "，算法按 identity 展示" : ""}。`
                        : " 全局默认刷新失败，以上为上次读取的值。")}
                  </>
                )}
              </p>
            </section>
            {models.isPending ? (
              <Spinner label="正在加载模型选项" />
            ) : models.isError ? (
              <ErrorState
                message={errorMessage(models.error) ?? "模型加载失败"}
                onRetry={() => void models.refetch()}
              />
            ) : (
              <BindingEditor
                models={models.data}
                fetchState={fetchState}
                onFetch={() => {
                  if (formRef.current) void fetchUpstreamModels(formRef.current);
                }}
                value={capabilities}
                onChange={(next) => {
                  setCapabilities(next);
                  setDirty(true);
                  // The owner is editing the row the server rejected; keep the
                  // stale field error from outliving its content.
                  setRowErrors(new Map());
                }}
                rowErrors={rowErrors}
              />
            )}
            <p className="muted">
              先把上游提供的模型加进列表，再在下方为它们选系统模型；系统模型还不存在时，保存会新建一个停用的系统模型。
            </p>
          </fieldset>
          <FieldFailure error={error} />
          {saveFailure && (
            <p role="status" className="text-sm text-[var(--warning)]">
              {saveFailure.note}
              {saveFailure.created.length > 0 &&
                ` ${saveFailure.created.map((modelId) => `「${modelId}」`).join("、")}`}
            </p>
          )}
          {error instanceof ApiError &&
            error.status === 409 &&
            error.code === "core_feature_unavailable" && (
              <p role="alert" className="text-sm text-[var(--warning)]">
                服务中仍有 core 未声明 protocol_conversion。请先把全部 core
                升级到支持协议转换的版本，再启用固定线协议。
              </p>
            )}
          {error instanceof ApiError &&
            error.status === 409 &&
            error.code !== "core_feature_unavailable" &&
            upstream && (
              <div className="grid justify-items-start gap-2">
                <p className="muted">能力版本已过期；重新加载服务器当前内容后再合并草稿。</p>
                <Button variant="secondary" onClick={() => void reloadCapabilities()}>
                  重新加载最新能力
                </Button>
              </div>
            )}
          {reloadNote && (
            <p role="status" className="text-sm text-[var(--warning)]">
              {reloadNote}
            </p>
          )}
          {upstream && (
            <ModelRouteScopePanel
              caption={`模型路由（${upstream.name}）`}
              title="模型路由"
              description={`只列出属于 ${upstream.name} 的规则，按列表顺序逐条尝试，第一条命中即生效；未命中时回退全局路由。`}
              scopeUpstreamId={upstream.id}
              models={models.data}
              upstreams={[upstream]}
              embedded
              showPreview
            />
          )}
          <div className="dialog-actions">
            <Button
              className="rounded-xl"
              type="submit"
              disabled={pending || !models.isSuccess || (upstream != null && revision == null)}
            >
              {pending ? "保存中…" : "保存上游"}
            </Button>
          </div>
        </form>
      </Editor>
      {toast &&
        createPortal(
          <div
            role="status"
            aria-live="polite"
            className="fixed left-1/2 top-6 z-[200] flex -translate-x-1/2 items-center gap-2 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-4 py-3 text-sm shadow-lg"
          >
            {toast.tone === "loading" ? (
              <Loader2 size={16} className="animate-spin" aria-hidden="true" />
            ) : (
              <CheckCircle2 size={16} className="text-[var(--success)]" aria-hidden="true" />
            )}
            <span>{toast.message}</span>
          </div>,
          document.body,
        )}
    </>
  );
}
function TestAction({ upstream }: { upstream: Upstream }) {
  const [result, setResult] = useState<TestResult>();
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
          void upstreamsApi
            .test(upstream.id)
            .then(setResult)
            .catch(setError)
            .finally(() => setPending(false));
        }}
      >
        {pending ? "测试中…" : "测试连接"}
      </Button>
      {!pending && !result && !error && <small className="muted">本次会话尚未测试</small>}
      {result && (
        <div role="status" className="max-w-72 whitespace-normal break-words">
          <StatusBadge tone={result.ok ? "neutral" : "error"}>
            {result.ok ? "测试成功" : "测试失败"}
          </StatusBadge>
          <p>
            HTTP {result.status ?? "未收到响应"} · {result.duration_ms} ms
          </p>
          {result.error && <p className="field-error">{result.error}</p>}
        </div>
      )}
      <FormError error={error} />
    </div>
  );
}
export default function UpstreamsPage() {
  const client = useQueryClient();
  const location = useLocation();
  const navigate = useNavigate();
  const createMatch = useMatch("/upstreams/new");
  const editMatch = useMatch("/upstreams/:upstream_id/edit");
  const locationState = location.state as {
    upstreamDraft?: UpstreamDraft;
    initialCapabilities?: readonly Capability[];
    initialFetchState?: ModelFetchState;
  } | null;
  const handoffId = new URLSearchParams(location.search).get(HUB_HANDOFF_PARAM);
  const [handoffPrefill, setHandoffPrefill] = useState<HubHandoffPrefill | null>(null);
  const [handoffError, setHandoffError] = useState<string | null>(null);
  const handoffSettled = useRef(false);
  const handoffRun = useRef(0);
  const handoffPending = useRef<{
    resolve: () => void;
    reject: (failure: Error) => void;
    timer: number;
  } | null>(null);
  const draft = handoffPrefill
    ? {
        name: handoffPrefill.name,
        base_url: handoffPrefill.base_url,
        api_key: handoffPrefill.api_key,
      }
    : locationState?.upstreamDraft;
  const initialCapabilities = handoffPrefill?.capabilities ?? locationState?.initialCapabilities;
  const initialFetchState = handoffPrefill
    ? { status: "success" as const, models: handoffPrefill.candidates, at: Date.now() }
    : locationState?.initialFetchState;
  useEffect(() => {
    if (!handoffId || !createMatch) return;
    const run = ++handoffRun.current;
    const opener = window.opener;
    if (!opener) {
      setHandoffError("未找到 HUB Companion 父窗口；请从 HUB Companion 重新打开本页。");
      return;
    }
    let stopped = false;
    const send = (message: unknown) => {
      if (!stopped) opener.postMessage(message, HUB_COMPANION_ORIGIN);
    };
    const ready = window.setInterval(
      () => send({ type: "token-ne:hub-ready", handoff: handoffId }),
      500,
    );
    const readyTimeout = window.setTimeout(() => {
      window.clearInterval(ready);
      setHandoffError("等待 HUB Companion 预填超时；请回到 HUB Companion 重新打开本页。");
    }, 15_000);
    const finish = (failure?: Error) => {
      const pending = handoffPending.current;
      if (!pending) return;
      window.clearTimeout(pending.timer);
      handoffPending.current = null;
      if (failure) pending.reject(failure);
      else pending.resolve();
    };
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== HUB_COMPANION_ORIGIN || event.source !== opener) return;
      const data = asHandoffRecord(event.data);
      if (!data || data.handoff !== handoffId) return;
      if (data.type === "hub-companion:prefill") {
        const payload = asHandoffRecord(data.payload);
        if (
          !payload ||
          typeof payload.name !== "string" ||
          typeof payload.base_url !== "string" ||
          typeof payload.api_key !== "string" ||
          !Array.isArray(payload.capabilities) ||
          !payload.capabilities.every(asHandoffCapability) ||
          !Array.isArray(payload.candidates) ||
          !payload.candidates.every((candidate) => typeof candidate === "string")
        ) {
          setHandoffError("HUB Companion 返回的预填信息不完整。");
          return;
        }
        window.clearInterval(ready);
        window.clearTimeout(readyTimeout);
        setHandoffError(null);
        setHandoffPrefill({
          name: payload.name,
          base_url: payload.base_url,
          api_key: payload.api_key,
          capabilities: payload.capabilities as Capability[],
          candidates: payload.candidates as string[],
        });
        return;
      }
      if (data.type === "hub-companion:created") {
        handoffSettled.current = true;
        finish();
        window.close();
        return;
      }
      if (data.type === "hub-companion:error") {
        const payload = asHandoffRecord(data.payload);
        finish(
          new Error(
            typeof payload?.message === "string" ? payload.message : "HUB Companion 创建上游失败。",
          ),
        );
        return;
      }
      if (data.type === "hub-companion:canceled") {
        handoffSettled.current = true;
        setHandoffError("HUB Companion 已取消该创建流程。");
        finish(new Error("HUB Companion 已取消该创建流程。"));
        window.close();
        return;
      }
    };
    send({ type: "token-ne:hub-ready", handoff: handoffId });
    window.addEventListener("message", onMessage);
    return () => {
      stopped = true;
      window.clearInterval(ready);
      window.clearTimeout(readyTimeout);
      window.removeEventListener("message", onMessage);
      window.setTimeout(() => {
        if (handoffRun.current !== run || handoffSettled.current) return;
        handoffSettled.current = true;
        opener.postMessage(
          { type: "token-ne:hub-cancel", handoff: handoffId },
          HUB_COMPANION_ORIGIN,
        );
      }, 0);
      finish(new Error("已关闭 HUB Companion 创建页。"));
    };
  }, [handoffId, createMatch]);
  const upstreams = useQuery({
    queryKey: queryKeys.upstreams,
    queryFn: ({ signal }) => upstreamsApi.list(signal),
  });
  const egressProxies = useQuery({
    queryKey: queryKeys.egressProxies,
    queryFn: ({ signal }) => egressApi.list(signal),
  });
  const dataPlane = useQuery({
    queryKey: queryKeys.dataPlane,
    queryFn: ({ signal }) => coresApi.dataPlane(signal),
  });
  const editing = editMatch
    ? upstreams.data?.find((upstream) => upstream.id === editMatch.params.upstream_id)
    : undefined;
  const editorOpen = Boolean((createMatch && (!handoffId || handoffPrefill)) || editing);
  const [missingNotice, setMissingNotice] = useState(false);
  // A stale or unknown edit link returns to the list once the list has loaded.
  useEffect(() => {
    if (!editMatch || !upstreams.isSuccess || editing) return;
    setMissingNotice(true);
    void navigate("/upstreams", { replace: true });
  }, [editMatch, upstreams.isSuccess, editing, navigate]);
  useEffect(() => {
    if (!missingNotice) return;
    const timer = setTimeout(() => setMissingNotice(false), 5000);
    return () => clearTimeout(timer);
  }, [missingNotice]);
  const [catalog, setCatalog] = useState<Upstream>();
  const [batch, setBatch] = useState<CatalogSyncBatchItem[]>();
  const [batchError, setBatchError] = useState<unknown>();
  const [batchPending, setBatchPending] = useState(false);
  const refresh = async () => {
    await client.invalidateQueries({ queryKey: queryKeys.upstreams });
  };
  const submitHandoff = (body: UpstreamInput & { api_key: string }) => {
    const opener = window.opener;
    if (!opener || !handoffId) {
      return Promise.reject(new Error("HUB Companion 父窗口不可用。"));
    }
    const payload: HubHandoffSubmit = {
      name: body.name,
      base_url: body.base_url,
      enabled: body.enabled,
      models: body.models,
      wire_protocol: body.wire_protocol ?? null,
      request_compression_algorithm: body.request_compression_algorithm,
      egress_proxy_id: body.egress_proxy_id ?? null,
      connect_timeout_ms: body.connect_timeout_ms,
      first_byte_timeout_ms: body.first_byte_timeout_ms,
      idle_timeout_ms: body.idle_timeout_ms,
    };
    const { promise, resolve, reject } = (() => {
      let resolve!: () => void;
      let reject!: (failure: Error) => void;
      const promise = new Promise<void>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    })();
    const timer = window.setTimeout(() => {
      handoffPending.current = null;
      reject(new Error("HUB Companion 未在 60 秒内返回创建结果。"));
    }, 60_000);
    handoffPending.current = { resolve, reject, timer };
    opener.postMessage(
      { type: "token-ne:hub-submit", handoff: handoffId, payload },
      HUB_COMPANION_ORIGIN,
    );
    return promise;
  };
  const closeHandoffWindow = () => {
    if (!handoffSettled.current) {
      window.opener?.postMessage(
        { type: "token-ne:hub-cancel", handoff: handoffId },
        HUB_COMPANION_ORIGIN,
      );
    }
    window.close();
  };
  async function syncAll() {
    if (batchPending) return;
    setBatchPending(true);
    setBatchError(undefined);
    setBatch(undefined);
    try {
      setBatch(await catalogApi.syncAll());
      await refresh();
    } catch (failure) {
      setBatchError(failure);
    } finally {
      setBatchPending(false);
    }
  }
  const revisionColumns: Column<Upstream>[] = [
    {
      key: "capabilities_revision",
      header: "能力版本",
      cell: (upstream) => <span className="tabular-nums">{upstream.capabilities_revision}</span>,
    },
  ];
  const catalogUpstream = catalog
    ? (upstreams.data?.find((upstream) => upstream.id === catalog.id) ?? catalog)
    : undefined;
  return (
    <>
      <PageTitle title="Upstreams" />
      {createMatch && handoffId && !handoffPrefill ? (
        <section className="surface-card" style={{ marginBottom: 16 }}>
          <div className="panel-heading">
            <div>
              <h2>等待 HUB Companion</h2>
              <p className="muted">正在从 HUB Companion 获取预填信息；请不要关闭本窗口。</p>
            </div>
          </div>
          <div className="px-5 pb-5">
            {handoffError ? (
              <p role="alert" className="field-error">
                {handoffError}
              </p>
            ) : (
              <Spinner label="正在等待预填信息" />
            )}
          </div>
        </section>
      ) : null}
      <section className="surface-card">
        <div className="panel-heading">
          <div>
            <h2>上游连接</h2>
            <p className="muted">候选按上游稳定升序尝试；测试不会自动改变启用状态。</p>
          </div>
          <div className="panel-controls">
            <Link className="button button-secondary rounded-xl" to="/system/proxy">
              出站代理
            </Link>
            <Button variant="secondary" disabled={batchPending} onClick={() => void syncAll()}>
              {batchPending ? "同步中…" : "同步全部目录"}
            </Button>
            <Button className="rounded-xl" onClick={() => void navigate("/upstreams/new")}>
              创建上游
            </Button>
          </div>
        </div>
        {missingNotice && (
          <p role="status" className="px-5 pb-4 text-sm text-[var(--warning)]">
            该上游不存在或已被删除，已返回上游列表。
          </p>
        )}
        {batch || batchError ? (
          <div className="grid gap-2 px-5 pb-5">
            {batch?.map((item) => (
              <p key={item.upstream_id} role="status" className="text-sm">
                {`${upstreams.data?.find((upstream) => upstream.id === item.upstream_id)?.name ?? item.upstream_id}：`}
                {item.state === "started"
                  ? "已启动同步"
                  : `跳过（${item.reason === "catalog_sync_running" ? "catalog_sync_running · 已有同步进行中" : (item.reason ?? "已跳过")}）`}
                {item.run_id && <code className="ml-2 text-xs break-all">{item.run_id}</code>}
              </p>
            ))}
            <FieldFailure error={batchError} />
          </div>
        ) : null}
        <div className="px-5 pb-5">
          <ManagementTable
            caption="上游列表"
            captionHidden
            stickyLastColumn
            rows={upstreams.data ?? []}
            rowKey={(upstream) => upstream.id}
            rowLabel={(upstream) => upstream.name}
            loading={upstreams.isPending}
            error={errorMessage(upstreams.error)}
            onRetry={() => void upstreams.refetch()}
            emptyTitle="暂无上游"
            emptyDescription="创建上游并添加上游模型与对应的系统模型后，才可能接流量。"
            emptyAction={
              <Button variant="secondary" onClick={() => void navigate("/upstreams/new")}>
                添加第一个上游
              </Button>
            }
            columns={[
              {
                key: "name",
                header: "名称 / 类型",
                cell: (upstream) => (
                  <div>
                    <strong>{upstream.name}</strong>
                    <p className="muted">{upstream.kind}</p>
                  </div>
                ),
              },
              {
                key: "source",
                header: "来源",
                cell: (upstream) => {
                  const source = upstreamSource(upstream);
                  return (
                    <div>
                      <StatusBadge tone={source.tone}>{source.label}</StatusBadge>
                      {source.detail && <p className="muted text-xs">{source.detail}</p>}
                    </div>
                  );
                },
              },
              {
                key: "url",
                header: "Base URL",
                cell: (upstream) => (
                  <Tooltip content={upstream.base_url}>
                    <span className="block max-w-40 truncate">{upstream.base_url}</span>
                  </Tooltip>
                ),
              },
              {
                key: "auth",
                header: "认证 / 密钥",
                cell: (upstream) => (
                  <div>
                    {upstream.auth_style}
                    <p className="muted">{upstream.api_key_hint ?? "未返回掩码"}</p>
                  </div>
                ),
              },
              {
                key: "enabled",
                header: "状态",
                cell: (upstream) => (
                  <div>
                    <StatusBadge tone={upstream.enabled ? "neutral" : "warning"}>
                      {upstream.enabled ? "启用" : "禁用"}
                    </StatusBadge>
                    <p className="muted text-xs">更新于 {formatTime(upstream.updated_at)}</p>
                  </div>
                ),
              },
              {
                key: "egress",
                header: "出站",
                cell: (upstream) => {
                  const egress = upstreamEgressLabel(upstream, egressProxies.data);
                  return <StatusBadge tone={egress.tone}>{egress.label}</StatusBadge>;
                },
              },
              {
                key: "compression",
                header: "请求压缩",
                cell: (upstream) => {
                  const policy = effectiveRequestCompression(upstream, dataPlane.data);
                  return (
                    <div>
                      <span>{compressionAlgorithmText(policy.algorithm)}</span>
                      <p className="muted text-xs">
                        {`${compressionLevelText(policy.level)} · 算法${policy.algorithmInherited ? "继承" : "覆盖"} · 级别全局`}
                      </p>
                      {dataPlane.isPending && <p className="muted text-xs">正在读取全局默认…</p>}
                      {dataPlane.isError && (
                        <p className="muted text-xs">
                          {dataPlane.data === undefined
                            ? policy.algorithmInherited
                              ? "全局默认读取失败，算法与级别以上为回退值"
                              : "全局默认读取失败，级别以上为回退值"
                            : "全局默认刷新失败，以上为上次读取的值"}
                        </p>
                      )}
                    </div>
                  );
                },
              },
              {
                key: "capabilities",
                header: "上游模型数",
                cell: (upstream) => upstream.models?.length ?? 0,
              },
              ...revisionColumns,
              {
                key: "test",
                header: "最近测试（本次会话）",
                cell: (upstream) => <TestAction key={upstream.updated_at} upstream={upstream} />,
              },
              {
                key: "actions",
                header: "操作",
                cell: (upstream) => (
                  <ActionGroup>
                    <Button
                      variant="secondary"
                      onClick={() =>
                        void navigate(`/upstreams/${encodeURIComponent(upstream.id)}/edit`)
                      }
                    >
                      编辑
                    </Button>
                    <Button variant="secondary" onClick={() => setCatalog(upstream)}>
                      目录与策略
                    </Button>
                    <DangerAction
                      label={upstream.enabled ? "禁用" : "启用"}
                      title={`${upstream.enabled ? "禁用" : "启用"} ${upstream.name}？`}
                      description={`禁用后该上游停止接收新请求。${
                        upstream.egress_proxy_id
                          ? "出站代理绑定保留；代理不可用时该上游没有候选，不会回退直连。"
                          : ""
                      }`}
                      action={async () => {
                        const current = await upstreamsApi.get(upstream.id);
                        await upstreamsApi.update(upstream.id, {
                          ...editable(current),
                          enabled: !upstream.enabled,
                        });
                        await refresh();
                      }}
                    />
                    <DangerAction
                      label="删除"
                      title={`删除 ${upstream.name}？`}
                      description={`将同时删除 ${upstream.models.length} 个上游模型，用量历史保留。此操作不可撤销。`}
                      action={async () => {
                        await upstreamsApi.remove(upstream.id);
                        await refresh();
                      }}
                    />
                  </ActionGroup>
                ),
              },
            ]}
          />
        </div>
      </section>
      {editorOpen && (
        <UpstreamEditor
          key={location.key}
          upstream={createMatch ? null : (editing ?? null)}
          draft={createMatch ? draft : undefined}
          initialCapabilities={createMatch ? initialCapabilities : undefined}
          initialFetch={initialFetchState}
          onSubmitOverride={createMatch && handoffId ? submitHandoff : undefined}
          lockConnection={Boolean(handoffId)}
          onClose={
            handoffId ? closeHandoffWindow : () => void navigate("/upstreams", { replace: true })
          }
          onSaved={
            handoffId
              ? async () => {
                  handoffSettled.current = true;
                }
              : refresh
          }
        />
      )}
      {editMatch && !editorOpen && !upstreams.isSuccess && (
        <Editor
          drawer
          title="编辑上游"
          description={
            upstreams.isError ? "上游列表加载失败，暂时无法打开编辑抽屉。" : "正在加载上游信息…"
          }
          onClose={() => void navigate("/upstreams", { replace: true })}
        >
          {upstreams.isError ? (
            <ErrorState
              message={errorMessage(upstreams.error) ?? "上游列表加载失败"}
              onRetry={() => void upstreams.refetch()}
            />
          ) : (
            <Spinner label="正在加载上游信息" />
          )}
        </Editor>
      )}
      {catalogUpstream && (
        <UpstreamCatalogDialog
          upstream={catalogUpstream}
          onClose={() => setCatalog(undefined)}
          onCapabilitiesChanged={refresh}
        />
      )}
    </>
  );
}
