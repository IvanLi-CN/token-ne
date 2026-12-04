import { ChevronDown, ChevronRight } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { Column } from "../../components/data-table";
import { PagePager } from "../../components/page-pager";
import { Button, Spinner, StatusBadge } from "../../components/primitives";
import { Tooltip } from "../../components/tooltip";
import { ManagementTable } from "../models/management-table";
import { displayNumber, displayTime } from "../overview/usage";
import type { Action } from "./actions";
import type { Deployment, Instance, Spool, Version } from "./api";
import { BlockedButton } from "./blocked-button";
import {
  compareVersionsDesc,
  instanceUnacked,
  isDeployed,
  pruneBlock,
  stoppableStates,
} from "./model";
import {
  coreStatusForVersion,
  coreStatusLabels,
  coreStatusTone,
  instanceStateLabels,
} from "./status";

const pageSize = 10;

function InstanceTable({
  version,
  instances,
  spoolById,
  onAction,
}: {
  version: Version;
  instances: Instance[];
  spoolById: Map<string, Spool>;
  onAction: (action: Action, event: React.MouseEvent<HTMLButtonElement>) => void;
}) {
  const columns: Column<Instance>[] = [
    {
      key: "name",
      header: "容器",
      cell: (row) => (
        <div>
          <code>{row.container_name}</code>
          <div className="muted text-xs">{row.version}</div>
        </div>
      ),
    },
    {
      key: "state",
      header: "状态",
      cell: (row) => <span className="text-xs">{instanceStateLabels[row.state] ?? row.state}</span>,
    },
    { key: "weight", header: "权重", cell: (row) => displayNumber(row.weight) },
    { key: "inflight", header: "在途", cell: (row) => displayNumber(row.inflight) },
    {
      key: "config",
      header: "配置 · 已应用 / 目标",
      cell: (row) => {
        const source = row.config_source ?? row.control_status?.config?.source;
        return (
          <div>
            <span className="tabular-nums">
              {displayNumber(row.config_revision_applied)} /{" "}
              {displayNumber(row.config_revision_desired)}
            </span>
            <div className="muted text-xs">{source ?? "来源未上报"}</div>
          </div>
        );
      },
    },
    {
      key: "spool",
      header: "Spool 未确认",
      cell: (row) => {
        const reported = spoolById.get(row.id);
        const item = reported ?? row.spool ?? row.control_status?.spool;
        const count = instanceUnacked(row, reported);
        return (
          <div>
            <span className="tabular-nums">{displayNumber(count)}</span>
            {item && (
              <div className="muted mt-1 text-xs">
                {displayNumber(item.bytes)} B · 丢弃 {displayNumber(item.dropped_total)}
              </div>
            )}
          </div>
        );
      },
    },
    { key: "heartbeat", header: "最近心跳", cell: (row) => displayTime(row.last_heartbeat_at) },
    {
      key: "actions",
      header: "操作",
      cell: (row) => (
        <div className="flex flex-wrap items-start gap-2">
          {stoppableStates[row.state] && (
            <>
              <Button
                variant="secondary"
                onClick={(event) => onAction({ kind: "drain", instance: row }, event)}
              >
                排水
              </Button>
              {row.state === "draining" && (
                <Button
                  variant="danger"
                  onClick={(event) => onAction({ kind: "force", instance: row }, event)}
                >
                  强制排水
                </Button>
              )}
            </>
          )}
          {row.state !== "pruned" && (
            <BlockedButton
              label="清理"
              reason={pruneBlock(row, instanceUnacked(row, spoolById.get(row.id)))}
              onClick={(event) => onAction({ kind: "prune", instance: row }, event)}
            />
          )}
        </div>
      ),
    },
  ];
  if (!instances.length) return <p className="muted px-4 py-4 text-sm">该版本暂无实例。</p>;
  return (
    <ManagementTable
      caption={`版本 ${version.version} 的实例`}
      captionHidden
      rows={instances}
      columns={columns}
      rowKey={(row) => row.id}
      rowLabel={(row) => `实例 ${row.container_name}`}
      stickyLastColumn
    />
  );
}

export function VersionInventory({
  versions,
  instances,
  deployments,
  spoolById,
  spoolPending,
  spoolError,
  onRetrySpool,
  onAction,
}: {
  versions: Version[];
  instances: Instance[];
  deployments: Deployment[];
  spoolById: Map<string, Spool>;
  spoolPending: boolean;
  spoolError?: string;
  onRetrySpool: () => void;
  onAction: (action: Action, event: React.MouseEvent<HTMLButtonElement>) => void;
}) {
  const [page, setPage] = useState(1);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const seenActive = useRef<Set<string>>(new Set());
  const activeByVersion = useMemo(() => {
    const active = new Map<string, { instanceCount: number; weight: number }>();
    for (const instance of instances) {
      if (instance.weight <= 0) continue;
      const current = active.get(instance.version) ?? { instanceCount: 0, weight: 0 };
      active.set(instance.version, {
        instanceCount: current.instanceCount + 1,
        weight: current.weight + instance.weight,
      });
    }
    return active;
  }, [instances]);
  const activeVersionIds = useMemo(
    () => versions.filter((version) => activeByVersion.has(version.version)).map((row) => row.id),
    [versions, activeByVersion],
  );
  useEffect(() => {
    const newlyActive = activeVersionIds.filter((id) => !seenActive.current.has(id));
    if (!newlyActive.length) return;
    for (const id of newlyActive) seenActive.current.add(id);
    setExpanded((current) => new Set([...current, ...newlyActive]));
  }, [activeVersionIds]);

  const sorted = useMemo(
    () =>
      [...versions].sort(
        (a, b) =>
          compareVersionsDesc(a.version, b.version) ||
          (b.created_at ?? "").localeCompare(a.created_at ?? "") ||
          a.id.localeCompare(b.id),
      ),
    [versions],
  );
  const sortedSignature = useMemo(() => sorted.map((row) => row.id).join("|"), [sorted]);
  const previousSignature = useRef<string | null>(null);
  useEffect(() => {
    if (previousSignature.current !== null && previousSignature.current !== sortedSignature) {
      setPage(1);
    }
    previousSignature.current = sortedSignature;
  }, [sortedSignature]);
  const pageCount = Math.max(1, Math.ceil(sorted.length / pageSize));
  useEffect(() => {
    if (page > pageCount) setPage(pageCount);
  }, [page, pageCount]);
  const visible = sorted.slice((page - 1) * pageSize, page * pageSize);
  const instancesByVersion = useMemo(() => {
    const grouped = new Map<string, Instance[]>();
    for (const instance of instances) {
      const rows = grouped.get(instance.version) ?? [];
      rows.push(instance);
      grouped.set(instance.version, rows);
    }
    return grouped;
  }, [instances]);
  const versionById = useMemo(
    () => new Map(versions.map((row) => [row.id, row.version])),
    [versions],
  );
  const latestDeployment = useMemo(() => {
    const latest = new Map<string, Deployment>();
    for (const deployment of deployments) {
      const source = deployment.from_version
        ? (versionById.get(deployment.from_version) ?? deployment.from_version)
        : null;
      for (const version of [deployment.to_version, source]) {
        if (!version || latest.has(version)) continue;
        latest.set(version, deployment);
      }
    }
    return latest;
  }, [deployments, versionById]);
  const deploymentInProgress = deployments.some(isDeployed);

  const columns: Column<Version>[] = [
    {
      key: "version",
      header: "版本",
      cell: (row) => {
        const open = expanded.has(row.id);
        return (
          <div className="flex flex-wrap items-start gap-2">
            <Button
              variant="secondary"
              ghost
              icon
              aria-expanded={open}
              aria-controls={`core-instances-${row.id}`}
              aria-label={`${open ? "折叠" : "展开"}版本 ${row.version} 的实例`}
              onClick={() =>
                setExpanded((current) => {
                  const next = new Set(current);
                  if (next.has(row.id)) next.delete(row.id);
                  else next.add(row.id);
                  return next;
                })
              }
            >
              {open ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
            </Button>
            <div>
              <strong className="font-mono">{row.version}</strong>
              {row.created_at && (
                <div className="muted text-xs">登记 {displayTime(row.created_at)}</div>
              )}
            </div>
          </div>
        );
      },
    },
    {
      key: "status",
      header: "状态",
      cell: (row) => {
        const status = coreStatusForVersion(
          row.version,
          instancesByVersion.get(row.version) ?? [],
          deployments,
          versionById,
        );
        const deployment = latestDeployment.get(row.version);
        return (
          <div>
            <StatusBadge tone={coreStatusTone(status)}>{coreStatusLabels[status]}</StatusBadge>
            {deployment && (
              <div className="muted mt-1 text-xs">{displayTime(deployment.updated_at)}</div>
            )}
          </div>
        );
      },
    },
    {
      key: "image",
      header: "镜像",
      cell: (row) => (
        <div className="max-w-64">
          <Tooltip content={row.image_ref}>
            <code className="block truncate">{row.image_ref}</code>
          </Tooltip>
          <Tooltip content={row.image_digest ?? "未登记 digest"}>
            <code className="muted block truncate text-xs">
              {row.image_digest ?? "未登记 digest"}
            </code>
          </Tooltip>
        </div>
      ),
    },
    {
      key: "protocol",
      header: "协议 / Schema",
      cell: (row) => (
        <span className="text-xs">
          协议 {row.protocol_version} · Schema {row.config_schema_min}–{row.config_schema_max}
        </span>
      ),
    },
    {
      key: "instances",
      header: "实例（活跃 / 共）",
      cell: (row) => {
        const active = activeByVersion.get(row.version);
        const total = instancesByVersion.get(row.version)?.length ?? 0;
        return (
          <span className="tabular-nums">
            {active?.instanceCount ?? 0} / {total}
          </span>
        );
      },
    },
    {
      key: "actions",
      header: "操作",
      cell: (row) => (
        <div className="flex flex-wrap items-start gap-2">
          <BlockedButton
            label="开始部署"
            reason={deploymentInProgress ? "已有部署正在进行。" : undefined}
            onClick={(event) => onAction({ kind: "deploy", version: row }, event)}
          />
          <Button
            variant="secondary"
            onClick={(event) => onAction({ kind: "pull", version: row }, event)}
          >
            拉取镜像
          </Button>
        </div>
      ),
    },
  ];

  return (
    <section id="core-inventory" className="surface-card anchor-card">
      <div className="panel-heading">
        <div>
          <h2>核心实例与版本</h2>
          <p className="muted">按版本倒序；展开版本查看实例与排水、清理操作。</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <StatusBadge>{versions.length} 个版本</StatusBadge>
          <Button onClick={(event) => onAction({ kind: "register" }, event)}>登记版本</Button>
        </div>
      </div>
      <div className="space-y-3 px-4 pb-6 sm:px-6">
        {spoolPending && <Spinner label="正在加载 Spool 摘要" />}
        {spoolError && (
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span role="alert">{spoolError}</span>
            <Button variant="secondary" onClick={onRetrySpool}>
              重试 Spool
            </Button>
          </div>
        )}
        <ManagementTable
          caption="核心实例与版本"
          captionHidden
          rows={visible}
          columns={columns}
          rowKey={(row) => row.id}
          rowLabel={(row) => `版本 ${row.version}`}
          stickyLastColumn
          rowExpansion={{
            isExpanded: (row) => expanded.has(row.id),
            render: (row) => (
              <div id={`core-instances-${row.id}`} className="table-expanded-content">
                <InstanceTable
                  version={row}
                  instances={instancesByVersion.get(row.version) ?? []}
                  spoolById={spoolById}
                  onAction={onAction}
                />
              </div>
            ),
          }}
          emptyTitle="暂无核心版本"
          emptyDescription="登记镜像、协议和配置 Schema 范围后开始部署。"
          emptyAction={
            <Button variant="secondary" onClick={(event) => onAction({ kind: "register" }, event)}>
              登记版本
            </Button>
          }
        />
        <PagePager
          page={page}
          pageCount={pageCount}
          total={versions.length}
          unit="个版本"
          label="版本分页"
          onPageChange={setPage}
        />
      </div>
    </section>
  );
}
