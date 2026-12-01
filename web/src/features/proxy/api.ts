import { apiRequest } from "../../lib/api";
import { listData } from "../models/api";

/** 列表/详情只带 scheme+host 脱敏值；完整 URL 通过显式回显端点读取。 */
export interface ProxySubscription {
  id: string;
  name: string;
  /** 保留域名和端口，路径/查询/片段以星号隐藏。 */
  url: string;
  has_url: boolean;
  interval_seconds: number;
  cron_expression: string;
  enabled: boolean;
  last_refresh_at?: string | null;
  last_success_at?: string | null;
  last_error?: string | null;
  consecutive_failures: number;
  /** 订阅停用时计划任务清空 next_run_at。 */
  next_run_at?: string | null;
  node_count: number;
  created_at: string;
  updated_at: string;
}

export interface ProxySubscriptionURL {
  url: string;
}

export interface ProxySubscriptionInput {
  name: string;
  /** 编辑时留空表示保留原 URL。 */
  url?: string;
  /** 创建时省略，由服务端沿用当前全局频率。 */
  cron_expression?: string;
  enabled: boolean;
}

export type ProxySubscriptionTrigger = "scheduled" | "manual";
export type ProxySubscriptionRunStatus = "running" | "succeeded" | "failed" | "cancelled";

/** 刷新批次计数使用控制面 store 的 JSON 字段名。 */
export interface ProxyRefreshSummary {
  Discovered?: number;
  Added?: number;
  Updated?: number;
  Missing?: number;
  Rejected?: number;
  discovered?: number;
  added?: number;
  updated?: number;
  missing?: number;
  rejected?: number;
  [key: string]: unknown;
}

export interface ProxySubscriptionRun {
  id: string;
  task_key: string;
  trigger: ProxySubscriptionTrigger;
  status: ProxySubscriptionRunStatus;
  started_at: string;
  finished_at?: string | null;
  summary?: ProxyRefreshSummary | string | null;
  error?: string | null;
}

export interface ProxySubscriptionRefresh {
  run: ProxySubscriptionRun;
  subscription: ProxySubscription;
}

export type ProxyImportStatus = "valid" | "invalid" | "duplicate";

/** 预览/提交的逐条结果只含安全摘要：没有密码、UUID 或完整分享链接。 */
export interface ProxyImportEntry {
  line?: number;
  name?: string;
  protocol?: string;
  server?: string;
  port?: number;
  transport?: string;
  tls?: string;
  has_credentials?: boolean;
  status: ProxyImportStatus;
  code?: string;
  message?: string;
  id?: string;
}

export interface ProxyImportView {
  format: string;
  entries: ProxyImportEntry[];
  imported?: number;
  skipped?: number;
  rejected?: number;
}

export const proxySubscriptionsApi = {
  list: (signal?: AbortSignal) => listData<ProxySubscription>("/proxy-subscriptions", signal),
  get: (id: string) =>
    apiRequest<ProxySubscription>(`/proxy-subscriptions/${encodeURIComponent(id)}`),
  create: (body: ProxySubscriptionInput) =>
    apiRequest<ProxySubscription>("/proxy-subscriptions", { method: "POST", body }),
  update: (id: string, body: ProxySubscriptionInput) =>
    apiRequest<ProxySubscription>(`/proxy-subscriptions/${encodeURIComponent(id)}`, {
      method: "PUT",
      body,
    }),
  remove: (id: string) =>
    apiRequest<void>(`/proxy-subscriptions/${encodeURIComponent(id)}`, { method: "DELETE" }),
  refresh: (id: string) =>
    apiRequest<ProxySubscriptionRefresh>(`/proxy-subscriptions/${encodeURIComponent(id)}/refresh`, {
      method: "POST",
    }),
  revealURL: (id: string) =>
    apiRequest<ProxySubscriptionURL>(`/proxy-subscriptions/${encodeURIComponent(id)}/url`),
  /** 抓取并解析 URL，返回脱敏预览；不会保存订阅。 */
  validate: (url: string) =>
    apiRequest<ProxyImportView>("/proxy-subscriptions/validate", {
      method: "POST",
      body: { url },
    }),
};

export const proxyImportsApi = {
  preview: (content: string) =>
    apiRequest<ProxyImportView>("/proxy-imports/preview", {
      method: "POST",
      body: { content },
    }),
  commit: (content: string) =>
    apiRequest<ProxyImportView>("/proxy-imports", { method: "POST", body: { content } }),
};

export const intervalPresets: { value: number; label: string }[] = [
  { value: 300, label: "5 分钟" },
  { value: 900, label: "15 分钟" },
  { value: 3600, label: "1 小时" },
  { value: 21600, label: "6 小时" },
  { value: 86400, label: "1 天" },
];

export function formatInterval(seconds: number): string {
  const preset = intervalPresets.find((item) => item.value === seconds);
  if (preset) return preset.label;
  if (seconds % 86400 === 0) return `${seconds / 86400} 天`;
  if (seconds % 3600 === 0) return `${seconds / 3600} 小时`;
  if (seconds % 60 === 0) return `${seconds / 60} 分钟`;
  return `${seconds} 秒`;
}
