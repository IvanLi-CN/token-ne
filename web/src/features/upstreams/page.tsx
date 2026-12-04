import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Link, useLocation, useMatch, useNavigate } from "react-router";
import type { Column } from "../../components/data-table";
import { FieldFailure } from "../../components/field-errors";
import { Button, ErrorState, PageTitle, Spinner, StatusBadge } from "../../components/primitives";
import { Tooltip } from "../../components/tooltip";
import { type CatalogSyncBatchItem, catalogApi } from "../../lib/api";
import {
  compressionAlgorithmText,
  compressionLevelText,
  effectiveRequestCompression,
} from "../../lib/compression";
import { formatTime } from "../../lib/format";
import { queryKeys } from "../../lib/query-client";
import { coresApi } from "../cores/api";
import { ActionGroup, DangerAction, Editor, errorMessage, FormError } from "../models/management";
import { ManagementTable } from "../models/management-table";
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

import type { ModelFetchState } from "./binding-editor";
import { UpstreamCatalogDialog } from "./catalog";
import { upstreamEgressLabel } from "./egress";
import { timeouts, UpstreamEditor } from "./upstream-editor";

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
