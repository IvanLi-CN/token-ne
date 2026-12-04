import type { Column } from "../../components/data-table";
import { Button, StatusBadge } from "../../components/primitives";
import { Tooltip } from "../../components/tooltip";
import { displayNumber, displayTime } from "../overview/usage";
import type { Action } from "./actions";
import type { Deployment, Instance } from "./api";
import { BlockedButton } from "./blocked-button";
import { deploymentTone, isDeployed } from "./model";

export function shiftTargets(row: Deployment, instances: Instance[]) {
  if (row.next_weights && Object.keys(row.next_weights).length > 0) return row.next_weights;
  // Older control planes do not expose the next stage; keep the form usable
  // as a fallback, although the server may reject values that are not staged.
  if (Object.keys(row.target_weights).length > 0) return row.target_weights;
  return Object.fromEntries(
    instances
      .filter((instance) => instance.deployment_id === row.id || instance.weight > 0)
      .map((instance) => [instance.id, instance.weight]),
  );
}

export function canShift(row: Deployment, instances: Instance[]) {
  if (row.state !== "ready" && row.state !== "shifting") return "等待部署进入可切换阶段。";
  if (Object.keys(shiftTargets(row, instances)).length === 0) return "服务端尚未提供目标。";
  return undefined;
}

export function deploymentColumns({
  instancesById,
  versionsById,
  instances,
  onAction,
}: {
  instancesById: Map<string, Instance>;
  versionsById: Map<string, string>;
  instances: Instance[];
  onAction: (action: Action, event: React.MouseEvent<HTMLButtonElement>) => void;
}): Column<Deployment>[] {
  return [
    {
      key: "deployment",
      header: "部署 / 目标版本",
      cell: (row) => (
        <div>
          <strong>{row.to_version ?? "—"}</strong>
          <code className="muted block text-xs">{row.id}</code>
        </div>
      ),
    },
    {
      key: "state",
      header: "当前阶段",
      cell: (row) => <StatusBadge tone={deploymentTone(row.state)}>{row.state}</StatusBadge>,
    },
    {
      key: "weights",
      header: "权重：目标 → 下一阶段",
      cell: (row) => {
        const next = row.next_weights ?? {};
        const targets = [...new Set([...Object.keys(row.target_weights), ...Object.keys(next)])];
        if (targets.length === 0) return "—";
        return (
          <ul className="space-y-1 text-xs">
            {targets.map((target) => (
              <li key={target}>
                <Tooltip content={target}>
                  <code>
                    {instancesById.get(target)?.container_name ??
                      versionsById.get(target) ??
                      target}
                  </code>
                </Tooltip>{" "}
                ·{" "}
                <span className="tabular-nums">
                  {displayNumber(row.target_weights[target])} → {displayNumber(next[target])}
                </span>
              </li>
            ))}
          </ul>
        );
      },
    },
    {
      key: "error",
      header: "阻塞 / 最近错误",
      cell: (row) => (
        <span className="block max-w-64 whitespace-normal">
          {row.error || (row.state === "warming" ? "等待实例通过健康检查并应用目标配置。" : "—")}
        </span>
      ),
    },
    { key: "updated", header: "最近更新", cell: (row) => displayTime(row.updated_at) },
    {
      key: "actions",
      header: "操作",
      cell: (row) =>
        isDeployed(row) || row.state === "failed" ? (
          <div className="flex flex-wrap items-start gap-2">
            <BlockedButton
              label="切换权重"
              reason={canShift(row, instances)}
              onClick={(event) =>
                onAction(
                  {
                    kind: "shift",
                    deployment: { ...row, target_weights: shiftTargets(row, instances) },
                  },
                  event,
                )
              }
            />
            {row.state !== "rolling_back" && (
              <Button
                variant="secondary"
                onClick={(event) => onAction({ kind: "rollback", deployment: row }, event)}
              >
                回滚
              </Button>
            )}
          </div>
        ) : (
          "—"
        ),
    },
  ];
}
