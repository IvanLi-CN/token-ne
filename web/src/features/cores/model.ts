import { type Instance, postDrainProofBlock, type Spool } from "./api";

export const terminalStates: Record<string, true> = {
  completed: true,
  failed: true,
  rolled_back: true,
};
export const stoppableStates: Record<string, true> = {
  running: true,
  ready: true,
  draining: true,
};

export const isDeployed = (row: { state: string }) => !terminalStates[row.state];

export function instanceUnacked(instance: Instance, externalSpool?: Spool) {
  return (
    externalSpool?.unacked_events ??
    instance.spool_unacked ??
    instance.spool?.unacked_events ??
    instance.control_status?.spool?.unacked_events
  );
}

export function pruneBlock(instance: Instance, count: number | null | undefined) {
  if (count == null) return "尚未确认 spool 已清零。";
  if (count > 0) return `Spool 仍有 ${count} 条未确认事件。`;
  if (instance.state !== "stopped" || instance.weight !== 0)
    return "仅可清理已停止且权重为 0 的实例。";
  // 与服务端的清零证明同构：只有排水后观测到的零值才算证明，最后上报的
  // unacked 为 0 本身不能替代它。
  const drainStarted = instance.draining_started_at
    ? Date.parse(instance.draining_started_at)
    : Number.NaN;
  const zeroAt = instance.spool_zero_at ? Date.parse(instance.spool_zero_at) : Number.NaN;
  if (!Number.isFinite(drainStarted) || !Number.isFinite(zeroAt) || zeroAt < drainStarted)
    return postDrainProofBlock;
  return undefined;
}

const versionPart = (value: string) => {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : value;
};

/** Semantic-ish descending order for the X.Y.Z versions the control plane registers. */
export function compareVersionsDesc(a: string, b: string) {
  const left = a.split(/[.-]/).map(versionPart);
  const right = b.split(/[.-]/).map(versionPart);
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const l = left[index];
    const r = right[index];
    if (l === r) continue;
    if (l === undefined) return 1;
    if (r === undefined) return -1;
    if (typeof l === "number" && typeof r === "number") return r - l;
    return String(r).localeCompare(String(l));
  }
  return 0;
}

export function deploymentTone(state: string) {
  if (state === "failed") return "error";
  if (state === "blocked") return "warning";
  if (state === "completed") return "success";
  if (state === "rolled_back") return "warning";
  return "neutral";
}

/**
 * Versions actually serving traffic, newest first: an instance must hold a
 * positive weight to count, so a warming or fully drained replica never shows.
 */
export function activeVersions(instances: Instance[]) {
  return [...new Set(instances.filter((row) => row.weight > 0).map((row) => row.version))].sort(
    compareVersionsDesc,
  );
}
