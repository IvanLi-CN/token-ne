import { apiRequest } from "../../lib/api";
import { listData } from "../models/api";
import type { ProxySubscriptionRun } from "../proxy/api";

/** Durable scheduler row; the first release only has proxy subscription refreshes. */
export interface ScheduledTask {
  key: string;
  kind: string;
  subject_id?: string | null;
  interval_seconds: number;
  cron_expression: string;
  enabled: boolean;
  next_run_at?: string | null;
  lease_until?: string | null;
  last_started_at?: string | null;
  last_finished_at?: string | null;
  last_status?: string | null;
  last_error?: string | null;
  consecutive_failures: number;
  created_at: string;
  updated_at: string;
}

export type ScheduledTaskRun = ProxySubscriptionRun;

export interface ScheduledTaskRunResult {
  run: ScheduledTaskRun;
  task: ScheduledTask;
}

export interface PlanTaskType {
  task_type: string;
  label: string;
  group_key: string;
  group_label: string;
  lane: "scheduled" | "user_sync" | "realtime";
  triggerable: boolean;
  trigger_params: {
    name: string;
    label: string;
    kind: string;
    min?: number;
    max?: number;
    default?: number;
  }[];
}

export const planTasksApi = {
  list: (signal?: AbortSignal) =>
    apiRequest<{ items: PlanTaskType[] }>("/plan-tasks", { signal }).then((result) => result.items),
};

export const scheduledTasksApi = {
  list: (signal?: AbortSignal) => listData<ScheduledTask>("/scheduled-tasks", signal),
  runs: (key: string, limit = 20) =>
    apiRequest<{ data: ScheduledTaskRun[] }>(
      `/scheduled-tasks/${encodeURIComponent(key)}/runs?limit=${limit}`,
    ).then((result) => result.data),
  allRuns: (limit = 100, signal?: AbortSignal) =>
    apiRequest<{ data: ScheduledTaskRun[] }>(`/scheduled-task-runs?limit=${limit}`, {
      signal,
    }).then((result) => result.data),
  schedule: (key: string, cronExpression: string) =>
    apiRequest<ScheduledTask>(`/scheduled-tasks/${encodeURIComponent(key)}`, {
      method: "PATCH",
      body: { cron_expression: cronExpression },
    }),
  run: (key: string) =>
    apiRequest<ScheduledTaskRunResult>(`/scheduled-tasks/${encodeURIComponent(key)}/run`, {
      method: "POST",
    }),
};
