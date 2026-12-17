import type { LiveUpstreamEgressMember } from "./contract";
import type { LiveStatus } from "./engine";

export const liveStatusMeta: Record<
  LiveStatus,
  { label: string; tone: "success" | "warning" | "error" | "neutral" }
> = {
  connecting: { label: "连接中", tone: "neutral" },
  live: { label: "实时", tone: "success" },
  stale: { label: "陈旧", tone: "warning" },
  offline: { label: "离线", tone: "error" },
  reconnecting: { label: "重连中", tone: "warning" },
  stopped: { label: "已停止", tone: "error" },
  unauthorized: { label: "会话失效", tone: "error" },
};

/**
 * Inflight is only known for a live-capable core that the hub actually polls
 * (running or warming). Old, draining and unreachable cores must render
 * unknown instead of a fabricated zero.
 */
export function instanceInflightKnown(instance: {
  state?: string;
  live_supported?: boolean;
}): boolean {
  return (
    instance.live_supported !== false &&
    (instance.state === "running" || instance.state === "warming")
  );
}

export function displayAgo(at: number | null, now: number): string {
  if (at === null) return "未知";
  const age = Math.max(0, now - at);
  if (age < 1_000) return "刚刚";
  if (age < 60_000) return `${Math.round(age / 1_000)} 秒前`;
  if (age < 3_600_000) return `${Math.round(age / 60_000)} 分钟前`;
  return `${Math.round(age / 3_600_000)} 小时前`;
}

export function displayAge(value: number | null | undefined): string {
  if (value == null) return "未知";
  // A frame can arrive after the render tick that carries `now`; an age is
  // never negative, so clamp instead of showing "-123 ms".
  const age = Math.max(0, value);
  if (age < 1_000) return `${Math.round(age)} ms`;
  if (age < 60_000) return `${(age / 1_000).toFixed(1)} 秒`;
  if (age < 3_600_000) return `${Math.round(age / 60_000)} 分钟`;
  return `${(age / 3_600_000).toFixed(1)} 小时`;
}

export function displayPercent(value: number | null | undefined): string {
  if (value == null) return "—";
  return `${(value * 100).toFixed(1)}%`;
}

export function displayBytes(value: number | null | undefined): string {
  if (value == null) return "—";
  if (value < 1_024) return `${value} B`;
  if (value < 1_048_576) return `${(value / 1_024).toFixed(1)} KiB`;
  if (value < 1_073_741_824) return `${(value / 1_048_576).toFixed(2)} MiB`;
  return `${(value / 1_073_741_824).toFixed(2)} GiB`;
}

export function displayRate(value: number | null | undefined): string {
  if (value == null) return "—";
  return value.toLocaleString("zh-CN", { maximumFractionDigits: 2 });
}

export function countdown(nextRetryAt: number | null, now: number): string {
  if (nextRetryAt === null) return "—";
  const seconds = Math.max(0, Math.ceil((nextRetryAt - now) / 1_000));
  return `${seconds} 秒后重试`;
}

export function cachedLabel(at: number | null): string {
  return at === null
    ? "上次快照（时间未知）"
    : `上次快照 · ${new Date(at).toLocaleTimeString("zh-CN", { hour12: false })}`;
}

export function comparisonLabel(value: number | null | undefined): string {
  if (value == null) return "基线未知";
  const sign = value > 0 ? "+" : "";
  return `${sign}${(value * 100).toFixed(1)}%`;
}

export function comparisonTone(
  value: number | null | undefined,
): "success" | "warning" | "neutral" {
  if (value == null) return "neutral";
  if (value > 0.1) return "warning";
  if (value < -0.1) return "success";
  return "neutral";
}

export const phaseMeta: Record<string, { label: string; className: string }> = {
  queued: { label: "排队中", className: "is-queued" },
  requesting: { label: "请求上游", className: "is-requesting" },
  responding: { label: "响应中", className: "is-responding" },
};

export const outcomeLabels: Record<string, string> = {
  success: "成功",
  upstream_error: "上游错误",
  local_error: "本地错误",
  client_disconnected: "客户端断开",
  aborted: "已中止",
};

export const errorScopeLabels = {
  service: "服务",
  client: "客户端",
  abort: "中止",
  all: "全部",
} as const;

export const egressStateMeta: Record<
  string,
  { label: string; tone: "success" | "warning" | "error" | "neutral" }
> = {
  pending: { label: "待生效", tone: "neutral" },
  swapping: { label: "切换中", tone: "warning" },
  ready: { label: "就绪", tone: "success" },
  degraded: { label: "退化", tone: "error" },
  disabled: { label: "停用", tone: "neutral" },
};

/** 成员的有效资格决定徽章：swapping 期间 effective 仍为真；全部无效才报错。 */
export function egressPoolTone(
  members: LiveUpstreamEgressMember[],
): "success" | "warning" | "error" | "neutral" {
  if (members.length === 0) return "neutral";
  if (members.length === 1) {
    const [member] = members;
    // 管理员主动停用或订阅节点待生效不是故障，沿用运行态语气。
    if (member.runtime_state === "disabled" || member.runtime_state === "pending") {
      return egressStateMeta[member.runtime_state].tone;
    }
    // Effective is the availability fact: swapping keeps routing to an existing
    // outbound, so it stays successful like before.
    return member.effective ? "success" : "error";
  }
  // 多成员也沿用同一条口径：管理员停用或订阅节点待生效不是故障，
  // 不能因为多了一个成员就把主动操作报成红色不可用。
  if (
    members.every(
      (member) => member.runtime_state === "disabled" || member.runtime_state === "pending",
    )
  ) {
    return "neutral";
  }
  const ready = members.filter((member) => member.effective);
  if (ready.length === members.length) return "success";
  return ready.length === 0 ? "error" : "warning";
}

/** 单成员沿用运行态名称；多成员只报可用比例，避免把名字挤进卡片。 */
export function egressPoolLabel(members: LiveUpstreamEgressMember[]): string {
  if (members.length === 1) {
    const [member] = members;
    if (member.runtime_state === "disabled" || member.runtime_state === "pending") {
      return egressStateMeta[member.runtime_state].label;
    }
    if (!member.effective) return "不可用";
    return egressStateMeta[member.runtime_state ?? "unknown"]?.label ?? "未知";
  }
  if (members.length > 0 && members.every((member) => member.runtime_state === "disabled")) {
    return "已停用";
  }
  if (
    members.length > 0 &&
    members.every(
      (member) => member.runtime_state === "disabled" || member.runtime_state === "pending",
    )
  ) {
    return "待生效";
  }
  const ready = members.filter((member) => member.effective).length;
  return `${ready}/${members.length} 可用`;
}

export function metricLabel(metric: string): string {
  return (
    (
      {
        requests: "请求量",
        tokens: "Token",
        cost: "费用",
        network: "网络",
      } as Record<string, string>
    )[metric] ?? metric
  );
}
