import type { Deployment, Instance } from "./api";
import { terminalStates } from "./model";

export type CoreStatus =
  | "failed"
  | "rolling_back"
  | "rolled_back"
  | "draining"
  | "warming"
  | "ready"
  | "shifting"
  | "serving"
  | "stopping"
  | "pruning"
  | "stopped"
  | "pruned"
  | "unused"
  | "historical";

export const coreStatusLabels: Record<CoreStatus, string> = {
  failed: "失败",
  rolling_back: "回滚中",
  rolled_back: "已回滚",
  draining: "排水中",
  warming: "预热中",
  ready: "待切换",
  shifting: "切换中",
  serving: "接流中",
  stopping: "停止中",
  pruning: "清理中",
  stopped: "已停止",
  pruned: "已清理",
  unused: "未部署",
  historical: "历史",
};

export const instanceStateLabels: Record<string, string> = {
  pending: "等待中",
  running: "运行中",
  draining: "排水中",
  stopping: "停止中",
  stopped: "已停止",
  pruning: "清理中",
  pruned: "已清理",
  failed: "失败",
  ready: "就绪",
  blocked: "阻塞",
};

export function coreStatusTone(status: CoreStatus): "success" | "warning" | "error" | "neutral" {
  if (status === "failed") return "error";
  if (status === "serving") return "success";
  if (
    status === "rolling_back" ||
    status === "draining" ||
    status === "warming" ||
    status === "ready" ||
    status === "shifting" ||
    status === "stopping" ||
    status === "pruning"
  ) {
    return "warning";
  }
  return "neutral";
}

const deploymentTime = (deployment: Deployment) =>
  Date.parse(deployment.updated_at || deployment.created_at || "") || 0;

function relevantDeployment(
  deployments: Deployment[],
  version: string,
  versionById?: Map<string, string>,
) {
  const involving = deployments.filter((deployment) => {
    const source = deployment.from_version
      ? (versionById?.get(deployment.from_version) ?? deployment.from_version)
      : null;
    return deployment.to_version === version || source === version;
  });
  const ongoing = involving
    .filter((deployment) => !terminalStates[deployment.state])
    .sort((left, right) => deploymentTime(right) - deploymentTime(left));
  if (ongoing.length > 0) return { deployment: ongoing[0], ongoing: true };
  const latest = [...involving].sort(
    (left, right) => deploymentTime(right) - deploymentTime(left),
  )[0];
  return { deployment: latest, ongoing: false };
}

/**
 * Collapse the deployment and instance state machines into the single display
 * status required by the Cores UI. The version is the unit: one chip per row
 * or chart track, never one chip per underlying state.
 */
export function coreStatusForVersion(
  version: string,
  instances: Instance[],
  deployments: Deployment[],
  versionById?: Map<string, string>,
): CoreStatus {
  const rows = instances.filter((instance) => instance.version === version);
  const active = rows.some((instance) => instance.weight > 0);
  const states = new Set(rows.map((instance) => instance.state));
  const { deployment, ongoing } = relevantDeployment(deployments, version, versionById);
  const state = deployment?.state;
  const sourceVersion = deployment?.from_version
    ? (versionById?.get(deployment.from_version) ?? deployment.from_version)
    : null;
  const role =
    deployment?.to_version === version ? "target" : sourceVersion === version ? "source" : "none";
  const failed =
    (role === "target" && state === "failed") ||
    (!deployment && states.size > 0 && [...states].every((value) => value === "failed"));
  if (failed) return "failed";
  if (state === "rolling_back") return "rolling_back";
  if (role === "target" && state === "rolled_back" && !active) return "rolled_back";
  if (role === "source" && state === "draining_old") return "draining";
  if (!deployment && !active && states.has("draining")) return "draining";
  if (role === "target" && (state === "pending" || state === "warming") && !active) {
    return "warming";
  }
  if (!deployment && !active && states.has("pending")) return "warming";
  if (role === "target" && state === "ready" && !active) return "ready";
  if (state === "shifting" && (role === "target" || role === "source")) return "shifting";
  if (active && !ongoing) return "serving";
  if (!active && states.has("stopping")) return "stopping";
  if (!active && states.has("pruning")) return "pruning";
  if (!active && states.size > 0 && [...states].every((value) => value === "stopped")) {
    return "stopped";
  }
  if (states.size > 0 && [...states].every((value) => value === "pruned")) return "pruned";
  if (rows.length === 0) return "unused";
  return "historical";
}
