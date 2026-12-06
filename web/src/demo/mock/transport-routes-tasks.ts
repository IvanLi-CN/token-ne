import type { ProxySubscriptionInput } from "../../features/proxy/api";
import { fixtureId } from "./fixture-kit";
import {
  allScheduledTaskRuns,
  createProxySubscription,
  proxySubscriptionBound,
  refreshProxySubscription,
  refreshRetentionTask,
  refreshSubscriptionTask,
  removeProxySubscription,
  updateDemoScheduledTaskSchedule,
  updatePolicy,
  updateProxySubscription,
} from "./mutations";
import { previewProxyImport } from "./proxy-imports";
import type { DemoState } from "./state-types";
import { bodyString, failure, json, notFound, type Route } from "./transport-http";

const demoScheduleAliases: Record<string, string> = {
  "@hourly": "0 * * * *",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@weekly": "0 0 * * 0",
  "@monthly": "0 0 1 * *",
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
};

function normalizeDemoCron(value: string): string | undefined {
  const source = demoScheduleAliases[value.trim()] ?? value.trim();
  const fields = source.split(/\s+/);
  if (fields.length !== 5) return undefined;
  const bounds = [
    [0, 59],
    [0, 23],
    [1, 31],
    [1, 12],
    [0, 7],
  ] as const;
  for (const [index, field] of fields.entries()) {
    const [min, max] = bounds[index];
    for (const part of field.split(",")) {
      const trimmed = part.trim();
      if (trimmed === "") return undefined;
      const [base, stepText] = trimmed.split("/");
      const step = stepText === undefined ? 1 : Number(stepText);
      if (!Number.isInteger(step) || step < 1) return undefined;
      if (base === "*") continue;
      const [startText, endText] = base.split("-");
      const start = Number(startText);
      const end = endText === undefined ? start : Number(endText);
      if (
        !Number.isInteger(start) ||
        !Number.isInteger(end) ||
        start < min ||
        end > max ||
        start > end
      )
        return undefined;
    }
  }
  return source;
}

function validateDemoSubscription(
  state: DemoState,
  body: ProxySubscriptionInput,
  create: boolean,
  currentId?: string,
) {
  const name = (body.name ?? "").trim();
  if (!name || name.length > 100) {
    return failure(422, "validation_failed", "订阅名称无效", [
      { path: "name", reason: "must contain 1 to 100 characters" },
    ]);
  }
  if (state.proxySubscriptions.some((row) => row.id !== currentId && row.name === name)) {
    return failure(409, "conflict", "订阅名称已存在", [
      { path: "name", reason: "a proxy subscription with this name already exists" },
    ]);
  }
  const raw = (body.url ?? "").trim();
  if (!raw && create) {
    return failure(422, "proxy_subscription_url_invalid", "订阅 URL 无效", [
      { path: "url", reason: "is required" },
    ]);
  }
  if (!raw) return undefined;
  if (raw.includes("••")) {
    return failure(422, "proxy_subscription_url_invalid", "订阅 URL 无效", [
      { path: "url", reason: "must not contain the masked URL; send an empty string to keep it" },
    ]);
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return failure(422, "proxy_subscription_url_invalid", "订阅 URL 无效", [
      { path: "url", reason: "must be an http(s) URL" },
    ]);
  }
  if (parsed.protocol !== "https:") {
    return failure(422, "proxy_subscription_url_invalid", "订阅 URL 无效", [
      { path: "url", reason: "must use https" },
    ]);
  }
  const duplicate = Object.entries(state.proxySubscriptionURLs).some(
    ([id, value]) => id !== currentId && value === raw,
  );
  if (duplicate) {
    return failure(409, "proxy_subscription_url_exists", "订阅 URL 已存在");
  }
  return undefined;
}

export const taskRoutes: Route[] = [
  {
    method: "GET",
    pattern: /^\/scheduled-task-runs$/,
    handler: (state) => json({ data: allScheduledTaskRuns(state) }),
  },
  {
    method: "PATCH",
    pattern: /^\/scheduled-tasks\/([^/]+)$/,
    handler: (state, call) => {
      const key = decodeURIComponent(call.path.split("/")[2]);
      const cron = normalizeDemoCron(bodyString(call.body, "cron_expression"));
      if (!cron) {
        return failure(422, "validation_failed", "invalid scheduled task", [
          { path: "cron_expression", reason: "must be a valid five-field cron expression" },
        ]);
      }
      const updated = updateDemoScheduledTaskSchedule(state, key, cron);
      return updated
        ? { response: json(updated), label: "更新计划任务频率" }
        : notFound("计划任务");
    },
  },
  {
    method: "GET",
    pattern: /^\/plan-tasks$/,
    handler: () =>
      json({
        items: [
          {
            task_type: "proxy.subscription.refresh",
            label: "订阅更新",
            group_key: "proxy",
            group_label: "代理",
            lane: "scheduled",
            triggerable: true,
            trigger_params: [],
          },
          {
            task_type: "retention.prune",
            label: "保留期清理",
            group_key: "system",
            group_label: "系统",
            lane: "scheduled",
            triggerable: true,
            trigger_params: [],
          },
          {
            task_type: "pricing.recalc",
            label: "费用重算",
            group_key: "system",
            group_label: "系统",
            lane: "scheduled",
            triggerable: true,
            trigger_params: [
              { name: "all_models", label: "全部模型", kind: "boolean" },
              { name: "models", label: "模型 ID", kind: "string" },
              { name: "from_at", label: "开始时间", kind: "datetime" },
              { name: "to_at", label: "结束时间", kind: "datetime" },
              { name: "force", label: "强制重算", kind: "boolean" },
            ],
          },
        ],
      }),
  },
  {
    method: "GET",
    pattern: /^\/scheduled-tasks$/,
    handler: (state) => json({ data: state.scheduledTasks }),
  },
  {
    method: "GET",
    pattern: /^\/scheduled-tasks\/([^/]+)\/runs$/,
    handler: (state, call) => {
      const key = decodeURIComponent(call.path.split("/")[2]);
      const task = state.scheduledTasks.find((row) => row.key === key);
      return task
        ? json({ data: allScheduledTaskRuns(state).filter((run) => run.task_key === key) })
        : notFound("计划任务");
    },
  },
  {
    method: "POST",
    pattern: /^\/scheduled-tasks\/([^/]+)\/run$/,
    handler: (state, call) => {
      const key = decodeURIComponent(call.path.split("/")[2]);
      const task = state.scheduledTasks.find((row) => row.key === key);
      if (!task) return notFound("计划任务");
      const result =
        task.kind === "retention.prune"
          ? refreshRetentionTask(state)
          : refreshSubscriptionTask(state);
      return result ? { response: json(result), label: "运行计划任务" } : notFound("计划任务");
    },
  },
  {
    method: "GET",
    pattern: /^\/proxy-subscriptions$/,
    handler: (state) => json({ data: state.proxySubscriptions }),
  },
  {
    method: "POST",
    pattern: /^\/proxy-subscriptions\/validate$/,
    handler: (_state, call) => {
      const url = bodyString(call.body, "url").trim();
      if (!url)
        return failure(422, "proxy_subscription_url_invalid", "subscription URL is invalid");
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        return failure(422, "proxy_subscription_url_invalid", "subscription URL is invalid");
      }
      if (parsed.protocol !== "https:")
        return failure(422, "proxy_subscription_url_invalid", "subscription URL must use https");
      if (!parsed.hostname.endsWith(".invalid") && parsed.hostname !== "xp.example.test")
        return failure(502, "proxy_subscription_fetch_failed", "subscription URL is unreachable");
      return json(
        previewProxyImport(
          `vless://demo-scene@validated-${fixtureId("node")}.invalid:443#demo-scene-validated`,
        ),
      );
    },
  },
  {
    method: "POST",
    pattern: /^\/proxy-subscriptions$/,
    handler: (state, call) => {
      const body = call.body as ProxySubscriptionInput;
      const invalid = validateDemoSubscription(state, body, true);
      if (invalid) return invalid;
      return {
        response: json(createProxySubscription(state, body), 201),
        label: `创建代理订阅 ${body.name}`,
      };
    },
  },
  {
    method: "GET",
    pattern: /^\/proxy-subscriptions\/([^/]+)\/url$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[2]);
      if (!state.proxySubscriptions.some((row) => row.id === id)) return notFound("代理订阅");
      const url = state.proxySubscriptionURLs[id];
      return url ? json({ url }) : notFound("代理订阅 URL");
    },
  },
  {
    method: "POST",
    pattern: /^\/proxy-subscriptions\/([^/]+)\/refresh$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[2]);
      const result = refreshProxySubscription(state, id);
      return result
        ? { response: json(result), label: `刷新代理订阅 ${result.subscription.name}` }
        : notFound("代理订阅");
    },
  },
  {
    method: "GET",
    pattern: /^\/proxy-subscriptions\/([^/]+)$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[2]);
      const subscription = state.proxySubscriptions.find((row) => row.id === id);
      return subscription ? json(subscription) : notFound("代理订阅");
    },
  },
  {
    method: "PUT",
    pattern: /^\/proxy-subscriptions\/([^/]+)$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[2]);
      const body = call.body as ProxySubscriptionInput;
      const invalid = validateDemoSubscription(state, body, false, id);
      if (invalid) return invalid;
      const updated = updateProxySubscription(state, id, body);
      return updated
        ? { response: json(updated), label: `更新代理订阅 ${updated.name}` }
        : notFound("代理订阅");
    },
  },
  {
    method: "DELETE",
    pattern: /^\/proxy-subscriptions\/([^/]+)$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[2]);
      if (proxySubscriptionBound(state, id))
        return failure(409, "proxy_subscription_bound", "订阅仍有节点被上游绑定", [
          { path: "subscription_id", reason: "an imported profile is still bound by an upstream" },
        ]);
      return removeProxySubscription(state, id)
        ? { response: new Response(null, { status: 204 }), label: `删除代理订阅 ${id}` }
        : notFound("代理订阅");
    },
  },
  {
    method: "GET",
    pattern: /^\/upstreams\/([^/]+)\/model-policy$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[2]);
      const policy = state.policies.find((row) => row.upstream_id === id);
      return policy ? json(policy) : notFound("上游策略");
    },
  },
  {
    method: "PUT",
    pattern: /^\/upstreams\/([^/]+)\/model-policy$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[2]);
      const body = call.body as {
        default_action: "allow" | "deny";
        allow_patterns: string[];
        deny_patterns: string[];
      };
      const updated = updatePolicy(state, id, body);
      return updated
        ? { response: json(updated), label: "更新上游承接策略" }
        : notFound("上游策略");
    },
  },
];
