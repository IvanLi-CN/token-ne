import type { FlowErrorInfo } from "./ports";

export type ErrorSource = FlowErrorInfo["source"];
export type ErrorKind =
  | "auth"
  | "forbidden"
  | "network"
  | "timeout"
  | "schema"
  | "conflict"
  | "validation"
  | "server"
  | "version"
  | "config";

const RETRYABLE_KINDS: Record<"network" | "timeout" | "server", true> = {
  network: true,
  timeout: true,
  server: true,
};

/** Every failure the companion surfaces is classified; messages never carry credentials. */
export class CompanionError extends Error {
  readonly source: ErrorSource;
  readonly kind: ErrorKind;
  readonly status: number | null;
  readonly retryable: boolean;
  readonly recovery: string;

  constructor(
    source: ErrorSource,
    kind: ErrorKind,
    message: string,
    options: { status?: number | null; retryable?: boolean; recovery?: string } = {},
  ) {
    super(sanitizeMessage(message));
    this.name = "CompanionError";
    this.source = source;
    this.kind = kind;
    this.status = options.status ?? null;
    this.retryable = options.retryable ?? kind in RETRYABLE_KINDS;
    this.recovery = options.recovery ?? defaultRecovery(source, kind);
  }

  toInfo(): FlowErrorInfo {
    return {
      source: this.source,
      kind: this.kind,
      message: this.message,
      status: this.status,
      retryable: this.retryable,
    };
  }
}

export function toCompanionError(error: unknown, source: ErrorSource = "flow"): CompanionError {
  if (error instanceof CompanionError) return error;
  if (error instanceof Error) {
    const timeout = error.name === "AbortError" || /timeout|timed out/i.test(error.message);
    return new CompanionError(source, timeout ? "timeout" : "network", error.message);
  }
  return new CompanionError(source, "network", String(error));
}

export function defaultRecovery(source: ErrorSource, kind: ErrorKind): string {
  if (source === "flow") {
    if (kind === "config") {
      return "请重新生成 HUB LLM Key 名称后重试；若持续失败，请在 HUB 中手动创建 Key。";
    }
    if (kind === "validation") return "请按当前流程提示修正后重试。";
    return "请按当前流程提示处理状态冲突后重试。";
  }
  if (kind === "config") {
    return "打开 Settings 检查 System API Key；若 token-ne 地址已变化，请从目标实例重新安装脚本。";
  }
  if (kind === "version" || kind === "schema") {
    if (source === "tokenne") {
      return "token-ne API 版本可能不匹配：请升级 token-ne，或从目标实例重新安装 HUB Companion。";
    }
    return "HUB 接口可能已变化：请重新登录 HUB 并升级 HUB Companion。";
  }
  if (source === "hub") {
    if (kind === "auth") return "在 hub.linux.do 重新登录后重试。";
    if (kind === "forbidden") return "在 HUB 中选择项目，并确认账号具有 API Keys 读取/写入权限；必要时换用管理员账号。";
    if (kind === "network") return "检查网络与 HUB 可用性后重试。";
  }
  if (source === "tokenne") {
    if (kind === "auth") return "System API Key 无效或已撤销：在 token-ne 系统 API Key 页面新建后粘贴到 Settings。";
    if (kind === "forbidden") return "System API Key 缺少 upstreams:write / upstreams:read / models:fetch scope。";
    if (kind === "network") return "检查当前脚本的 token-ne origin、@connect 与网络后重试。";
  }
  if (kind === "conflict") return "先处理同名上游或已关联的 HUB LLM Key，再重试。";
  return "按提示修正后重试；必要时在 HUB 与 token-ne 中人工核对。";
}

/** Redact token-shaped strings that a server or network layer might echo back. */
export function sanitizeMessage(input: string): string {
  const redacted = input
    .replace(/eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g, "[redacted-jwt]")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [redacted]")
    .replace(/\b(?:sk|tn|hk)_[A-Za-z0-9_-]{12,}/g, "[redacted-key]");
  return redacted.length > 400 ? `${redacted.slice(0, 397)}...` : redacted;
}
