import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { PagePager } from "../../components/page-pager";
import { ErrorState, PageHeader, Spinner, StatusBadge } from "../../components/primitives";
import { type Action, CoreActionDialog, coreError } from "../../features/cores/actions";
import { coresApi, coresPolling } from "../../features/cores/api";
import { canShift, deploymentColumns } from "../../features/cores/deployment-columns";
import { ManagementTable } from "../../features/models/management-table";
import { queryKeys } from "../../lib/query-client";

const pageSize = 10;

export default function CoreDeploymentsPage() {
  const [action, setAction] = useState<Action | null>(null);
  const [receipt, setReceipt] = useState("");
  const [page, setPage] = useState(1);
  const opener = useRef<HTMLButtonElement | null>(null);
  const cores = useQuery({
    queryKey: queryKeys.cores,
    queryFn: ({ signal }) => coresApi.list(signal),
    ...coresPolling,
  });
  const data = cores.isSuccess ? cores.data : undefined;
  const deployments = data?.deployments ?? [];
  const pageCount = Math.max(1, Math.ceil(deployments.length / pageSize));
  useEffect(() => {
    if (page > pageCount) setPage(pageCount);
  }, [page, pageCount]);
  const visible = deployments.slice((page - 1) * pageSize, page * pageSize);
  const instancesById = new Map(data?.instances.map((row) => [row.id, row]));
  const versionsById = new Map(data?.versions.map((row) => [row.id, row.version]));

  function open(next: Action, event: React.MouseEvent<HTMLButtonElement>) {
    opener.current = event.currentTarget;
    setReceipt("");
    setAction(next);
  }
  function restoreFocus() {
    const target = opener.current;
    if (target?.isConnected && !target.disabled) target.focus();
    else document.getElementById("page-title")?.focus();
  }
  function actionBlock(active: Action) {
    if (!data) return "无法确认最新核心状态。请刷新后重试。";
    if (!("deployment" in active)) return "该操作不属于部署记录。";
    const row = data.deployments.find((entry) => entry.id === active.deployment.id);
    if (
      !row ||
      row.updated_at !== active.deployment.updated_at ||
      row.state !== active.deployment.state
    )
      return "部署状态已更新。请关闭并重新检查。";
    if (active.kind === "shift") return canShift(row, data.instances);
    return undefined;
  }

  return (
    <>
      <PageHeader
        title="部署记录"
        description="按创建时间倒序，仅保留最近 100 条部署记录。"
        actions={
          <Link to="/system/cores" className="button button-secondary">
            返回 Cores
          </Link>
        }
      />
      {receipt && (
        <p role="status" className="break-all text-sm text-[var(--muted)]">
          {receipt}
        </p>
      )}
      {cores.isPending ? (
        <Spinner label="正在加载部署记录" />
      ) : cores.isError ? (
        <ErrorState message={coreError(cores.error)} onRetry={() => void cores.refetch()} />
      ) : (
        data && (
          <section className="surface-card">
            <div className="panel-heading">
              <div>
                <h2>部署列表</h2>
                <p className="muted">完整部署阶段、权重与阻塞记录。</p>
              </div>
              <StatusBadge>{deployments.length} 条</StatusBadge>
            </div>
            <div className="space-y-3 px-4 pb-6 sm:px-6">
              <ManagementTable
                caption="部署记录"
                captionHidden
                rows={visible}
                columns={deploymentColumns({
                  instancesById,
                  versionsById,
                  instances: data.instances,
                  onAction: open,
                })}
                rowKey={(row) => row.id}
                rowLabel={(row) => `部署 ${row.to_version ?? row.id}`}
                stickyLastColumn
                emptyTitle="暂无部署记录"
                emptyDescription="登记版本后可开始部署。"
              />
              <PagePager
                page={page}
                pageCount={pageCount}
                total={deployments.length}
                unit="条部署"
                label="部署记录分页"
                onPageChange={setPage}
              />
            </div>
          </section>
        )
      )}
      {action && (
        <CoreActionDialog
          action={action}
          block={actionBlock(action)}
          onClose={() => setAction(null)}
          onRestoreFocus={restoreFocus}
          onReceipt={setReceipt}
        />
      )}
    </>
  );
}
