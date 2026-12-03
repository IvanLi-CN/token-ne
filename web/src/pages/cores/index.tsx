import { useQuery } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { ErrorState, PageTitle, Spinner } from "../../components/primitives";
import { type Action, CoreActionDialog, coreError } from "../../features/cores/actions";
import { coresApi, coresPolling, type Spool } from "../../features/cores/api";
import { DataPlaneSettingsCard } from "../../features/cores/data-plane-settings";
import { canShift } from "../../features/cores/deployment-columns";
import { DeploymentSummary } from "../../features/cores/deployment-summary";
import {
  instanceUnacked,
  isDeployed,
  pruneBlock,
  stoppableStates,
} from "../../features/cores/model";
import { VersionInventory } from "../../features/cores/version-inventory";
import { useCardAnchorScroll } from "../../lib/card-anchor";
import { queryKeys } from "../../lib/query-client";

export default function CoresPage() {
  const [action, setAction] = useState<Action | null>(null);
  const [receipt, setReceipt] = useState("");
  const opener = useRef<HTMLButtonElement | null>(null);
  const cores = useQuery({
    queryKey: queryKeys.cores,
    queryFn: ({ signal }) => coresApi.list(signal),
    ...coresPolling,
  });
  const spool = useQuery({
    queryKey: [...queryKeys.cores, "spool"],
    queryFn: ({ signal }) => coresApi.spool(signal),
    ...coresPolling,
  });
  const traffic = useQuery({
    queryKey: [...queryKeys.cores, "traffic"],
    queryFn: ({ signal }) => coresApi.traffic(signal),
    refetchInterval: 5_000,
    refetchIntervalInBackground: false,
  });
  const data = cores.isSuccess ? cores.data : undefined;
  const cardsReady = data !== undefined;
  useCardAnchorScroll(cardsReady);
  const spoolById = new Map(
    spool.isSuccess ? spool.data.map((row) => [row.instance_id, row as Spool]) : [],
  );
  const instancesById = new Map(data?.instances.map((row) => [row.id, row]));
  const deploymentInProgress = data?.deployments.some(isDeployed) ?? false;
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
    if (active.kind === "deploy" && deploymentInProgress) return "已有部署正在进行。";
    if ("instance" in active) {
      const row = instancesById.get(active.instance.id);
      if (!row) return "目标实例已不存在。";
      if (active.kind === "prune")
        return pruneBlock(row, instanceUnacked(row, spoolById.get(row.id)));
      if (!stoppableStates[row.state]) return "实例已不能排水。";
      if (active.kind === "force" && row.state !== "draining")
        return "实例已不在排水状态，无法强制排水。请关闭并重新检查。";
    }
    if ("deployment" in active) {
      const row = data.deployments.find((entry) => entry.id === active.deployment.id);
      if (
        !row ||
        row.updated_at !== active.deployment.updated_at ||
        row.state !== active.deployment.state
      )
        return "部署状态已更新。请关闭并重新检查。";
      if (active.kind === "shift") return canShift(row, data.instances);
    }
  }

  return (
    <>
      <PageTitle title="Cores" />
      {receipt && (
        <p role="status" className="break-all text-sm text-[var(--muted)]">
          {receipt}
        </p>
      )}
      {cores.isPending ? (
        <Spinner label="正在加载核心状态" />
      ) : cores.isError ? (
        <ErrorState message={coreError(cores.error)} onRetry={() => void cores.refetch()} />
      ) : (
        data && (
          <>
            <DeploymentSummary
              versions={data.versions}
              instances={data.instances}
              deployments={data.deployments}
              traffic={traffic.isSuccess ? traffic.data : undefined}
            />
            <VersionInventory
              versions={data.versions}
              instances={data.instances}
              deployments={data.deployments}
              spoolById={spoolById}
              spoolPending={spool.isPending}
              spoolError={
                spool.isError
                  ? `独立 Spool 摘要加载失败：${coreError(spool.error)}。表内仅显示实例上报值。`
                  : undefined
              }
              onRetrySpool={() => void spool.refetch()}
              onAction={open}
            />
            <DataPlaneSettingsCard />
          </>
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
