import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Link, useLocation, useMatch, useNavigate } from "react-router";
import { FieldFailure } from "../../components/field-errors";
import { Button, ErrorState, PageTitle, Spinner } from "../../components/primitives";
import { type CatalogSyncBatchItem, catalogApi } from "../../lib/api";
import { queryKeys } from "../../lib/query-client";
import { coresApi } from "../cores/api";
import { Editor, errorMessage } from "../models/management";
import { ManagementTable } from "../models/management-table";
import { type Capability, egressApi, type Upstream, type UpstreamDraft, upstreamsApi } from "./api";
import type { ModelFetchState } from "./binding-editor";
import { UpstreamCatalogDialog } from "./catalog";
import { useHubHandoff } from "./hub-handoff";
import { upstreamColumns } from "./upstream-columns";
import { UpstreamEditor } from "./upstream-editor";

export default function UpstreamsList({
  embedded = false,
  onPresentationChange,
}: {
  embedded?: boolean;
  onPresentationChange?: (presentation: string) => void;
} = {}) {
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
  const handoff = useHubHandoff(Boolean(createMatch));
  // `?frame=page` gives the handoff popup (and any deep link) the form as a real
  // page instead of an overlay, so the window can close after a save.
  const pageFrame = new URLSearchParams(location.search).get("frame") === "page";
  const draft = handoff.prefill
    ? {
        name: handoff.prefill.name,
        base_url: handoff.prefill.base_url,
        api_key: handoff.prefill.api_key,
      }
    : locationState?.upstreamDraft;
  const initialCapabilities = handoff.prefill?.capabilities ?? locationState?.initialCapabilities;
  const initialFetchState = handoff.prefill
    ? { status: "success" as const, models: handoff.prefill.candidates, at: Date.now() }
    : locationState?.initialFetchState;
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
  const editorOpen = Boolean((createMatch && (!handoff.handoffId || handoff.prefill)) || editing);
  const [missingNotice, setMissingNotice] = useState(false);
  const doneHeadingRef = useRef<HTMLHeadingElement | null>(null);
  // The handoff creates the upstream through HUB Companion, so this page never
  // runs upstreamsApi.create and the list would still show the pre-save state.
  useEffect(() => {
    if (!handoff.done) return;
    void client.invalidateQueries({ queryKey: queryKeys.upstreams });
    doneHeadingRef.current?.focus();
  }, [handoff.done, client]);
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
  const catalogUpstream = catalog
    ? (upstreams.data?.find((upstream) => upstream.id === catalog.id) ?? catalog)
    : undefined;
  return (
    <>
      {!embedded && <PageTitle title="上游" />}
      {createMatch && handoff.handoffId && !handoff.prefill ? (
        <section className="surface-card" style={{ marginBottom: 16 }}>
          <div className="panel-heading">
            <div>
              <h2>等待 HUB Companion</h2>
              <p className="muted">正在从 HUB Companion 获取预填信息；请不要关闭本窗口。</p>
            </div>
          </div>
          <div className="px-5 pb-5">
            {handoff.error ? (
              <p role="alert" className="field-error">
                {handoff.error}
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
            {onPresentationChange ? (
              <Button variant="secondary" onClick={() => onPresentationChange("live")}>
                实时运行态
              </Button>
            ) : null}
            <Link className="button button-secondary rounded-xl" to="/upstreams/trash">
              回收站
            </Link>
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
            该上游不存在或已归档，已返回上游列表；归档的上游可在回收站恢复。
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
            columns={upstreamColumns({
              egressProxies,
              dataPlane,
              navigate,
              refresh,
              onCatalog: setCatalog,
            })}
          />
        </div>
      </section>
      {handoff.handoffId && handoff.done ? (
        <section className="card flex flex-col gap-4 p-6" role="status">
          <h2 ref={doneHeadingRef} className="text-lg font-semibold" tabIndex={-1}>
            上游已创建
          </h2>
          <p className="text-sm text-muted-foreground">
            {handoff.done.name
              ? `「${handoff.done.name}」已通过 token-ne 创建完成。`
              : "上游已通过 token-ne 创建完成。"}
            HUB Companion 已在 HUB 侧显示结果。请手动关闭本窗口。
          </p>
          <div className="flex flex-wrap gap-2">
            <Link className="button button-secondary rounded-xl" to="/upstreams">
              查看上游列表
            </Link>
            <Button type="button" onClick={handoff.dismiss}>
              关闭本窗口
            </Button>
          </div>
        </section>
      ) : null}
      {!(createMatch && handoff.handoffId && handoff.done) && editorOpen && (
        <UpstreamEditor
          key={location.key}
          upstream={createMatch ? null : (editing ?? null)}
          draft={createMatch ? draft : undefined}
          initialCapabilities={createMatch ? initialCapabilities : undefined}
          initialFetch={initialFetchState}
          onSubmitOverride={createMatch && handoff.handoffId ? handoff.submit : undefined}
          lockConnection={Boolean(handoff.handoffId)}
          frame={handoff.handoffId || pageFrame ? "page" : "drawer"}
          onClose={
            handoff.handoffId ? handoff.close : () => void navigate("/upstreams", { replace: true })
          }
          onSaved={
            handoff.handoffId
              ? async () => {
                  handoff.settle();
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
