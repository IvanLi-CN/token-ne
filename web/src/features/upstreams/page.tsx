import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft } from "lucide-react";
import { useEffect, useState } from "react";
import { Link, useLocation, useMatch, useNavigate } from "react-router";
import { FieldFailure } from "../../components/field-errors";
import { Button, ErrorState, PageHeader, PageTitle, Spinner } from "../../components/primitives";
import { type CatalogSyncBatchItem, catalogApi } from "../../lib/api";
import { queryKeys } from "../../lib/query-client";
import { coresApi } from "../cores/api";
import { errorMessage } from "../models/management";
import { ManagementTable } from "../models/management-table";
import { type Capability, egressApi, type Upstream, type UpstreamDraft, upstreamsApi } from "./api";
import type { ModelFetchState } from "./binding-editor";
import { UpstreamCatalogDialog } from "./catalog";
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
  // An older HUB Companion build still opens `/upstreams/new?hub_handoff=<id>`.
  // The handoff form has its own page now, so forward that URL there instead of
  // rendering a form without a heading or a way to cancel.
  const legacyHandoff = createMatch
    ? new URLSearchParams(location.search).get("hub_handoff")
    : null;
  useEffect(() => {
    if (!legacyHandoff) return;
    void navigate(`/upstreams/hub-handoff/new?hub_handoff=${encodeURIComponent(legacyHandoff)}`, {
      replace: true,
    });
  }, [legacyHandoff, navigate]);
  const draft = locationState?.upstreamDraft;
  const initialCapabilities = locationState?.initialCapabilities;
  const initialFetchState = locationState?.initialFetchState;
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
  const editorOpen = Boolean(createMatch || editing);
  const editorRoute = Boolean(createMatch || editMatch);
  const missingNotice = new URLSearchParams(location.search).get("missing") === "1";
  // A stale or unknown edit link returns to the list once the list has loaded.
  useEffect(() => {
    if (!editMatch || !upstreams.isSuccess || editing) return;
    void navigate("/upstreams?missing=1", { replace: true });
  }, [editMatch, upstreams.isSuccess, editing, navigate]);
  useEffect(() => {
    if (!missingNotice) return;
    const timer = setTimeout(() => {
      void navigate("/upstreams", { replace: true });
    }, 5000);
    return () => clearTimeout(timer);
  }, [missingNotice, navigate]);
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
      {editorRoute ? (
        <>
          <div className="upstream-editor-route">
            <PageHeader
              eyebrow="上游"
              title={createMatch ? "创建上游" : "编辑上游"}
              description="连接、请求策略与模型绑定分区管理；API Key 只写不读。"
              back={
                <Link
                  to="/upstreams?presentation=list"
                  className="page-back"
                  aria-label="返回上游列表"
                >
                  <ArrowLeft size={18} aria-hidden="true" />
                </Link>
              }
            />
            {editorOpen ? (
              <UpstreamEditor
                key={location.key}
                upstream={createMatch ? null : (editing ?? null)}
                draft={createMatch ? draft : undefined}
                initialCapabilities={createMatch ? initialCapabilities : undefined}
                initialFetch={initialFetchState}
                onClose={() => void navigate("/upstreams?presentation=list", { replace: true })}
                onSaved={refresh}
              />
            ) : upstreams.isError ? (
              <ErrorState
                message={errorMessage(upstreams.error) ?? "上游列表加载失败"}
                onRetry={() => void upstreams.refetch()}
              />
            ) : upstreams.isSuccess ? (
              <ErrorState message="该上游不存在或已归档；请回到上游列表，或从回收站恢复。" />
            ) : (
              <Spinner label="正在加载上游信息" />
            )}
          </div>
        </>
      ) : (
        <>
          {!embedded && <PageTitle title="上游" />}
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
        </>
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
