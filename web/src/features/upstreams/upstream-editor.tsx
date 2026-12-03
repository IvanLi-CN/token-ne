import { useQuery } from "@tanstack/react-query";
import { CheckCircle2, Loader2 } from "lucide-react";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router";
import { FieldFailure } from "../../components/field-errors";
import { Button, ErrorState, Spinner, Switch } from "../../components/primitives";
import { SegmentedControl, SegmentedField } from "../../components/segmented";
import { Select } from "../../components/select";
import { ApiError } from "../../lib/api";
import {
  compressionAlgorithmText,
  compressionLevelText,
  effectiveRequestCompression,
  requestCompressionAlgorithmOf,
  requestCompressionAlgorithms,
} from "../../lib/compression";
import { queryKeys } from "../../lib/query-client";
import { coresApi } from "../cores/api";
import { modelsApi } from "../models/api";
import { Editor, errorMessage, Field } from "../models/management";
import { ModelRouteScopePanel } from "../models/routes";
import {
  type Capability,
  egressApi,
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

export function UpstreamEditor({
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
