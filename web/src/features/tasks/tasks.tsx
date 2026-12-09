import * as Popover from "@radix-ui/react-popover";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Play, Settings2 } from "lucide-react";
import { type FormEvent, Fragment, useState } from "react";
import { Link } from "react-router";
import { Button, Spinner, StatusBadge, Switch } from "../../components/primitives";
import { Select } from "../../components/select";
import { Tooltip } from "../../components/tooltip";
import { pricesApi, type RecalcBatch } from "../../lib/api";
import { formatTime } from "../../lib/format";
import { queryKeys } from "../../lib/query-client";
import { useBusinessTimezone } from "../../lib/timezone";
import { ActionGroup, Editor, errorMessage, Field, FormError } from "../models/management";
import { recalcTotals } from "../prices/recalc-progress";
import { proxySubscriptionsApi } from "../proxy/api";
import { cronLabel, ScheduleControl } from "../schedule/cron";
import {
  type PlanTaskType,
  planTasksApi,
  type ScheduledTask,
  type ScheduledTaskRun,
  scheduledTasksApi,
} from "./api";

const statusTone: Record<string, "success" | "warning" | "error" | "neutral"> = {
  succeeded: "success",
  running: "warning",
  failed: "error",
  cancelled: "neutral",
};

const statusLabels: Record<string, string> = {
  succeeded: "成功",
  running: "运行中",
  failed: "失败",
  cancelled: "已取消",
};

const triggerLabels: Record<string, string> = {
  scheduled: "计划",
  manual: "手动",
  correction: "归属更正",
};

const recalcTaskKey = "pricing.recalc";
const recalcTask: ScheduledTask = {
  key: recalcTaskKey,
  kind: recalcTaskKey,
  subject_id: null,
  interval_seconds: 0,
  cron_expression: "",
  enabled: true,
  next_run_at: null,
  last_started_at: null,
  last_finished_at: null,
  last_status: null,
  last_error: null,
  consecutive_failures: 0,
  created_at: "",
  updated_at: "",
};

function recalcRun(batch: RecalcBatch): ScheduledTaskRun {
  const jobs = batch.jobs ?? [];
  const totals = recalcTotals(batch);
  const status =
    batch.status === "completed"
      ? "succeeded"
      : batch.status === "failed"
        ? "failed"
        : batch.status === "cancelled"
          ? "cancelled"
          : "running";
  return {
    id: batch.id,
    task_key: recalcTaskKey,
    trigger: "correction",
    status,
    started_at: batch.created_at,
    finished_at:
      status === "succeeded" || status === "failed" || status === "cancelled"
        ? batch.updated_at
        : null,
    summary: {
      Scanned: totals.scanned,
      Updated: totals.updated,
      Skipped: totals.skipped,
      Unknown: totals.unknown,
      Models: jobs.length,
      ModelsCompleted: jobs.filter((job) => job.status === "completed").length,
    },
    error: jobs.find((job) => job.error)?.error ?? null,
  };
}

function summaryValue(run: ScheduledTaskRun, key: string): number | undefined {
  let summary = run.summary;
  if (typeof summary === "string") {
    try {
      summary = JSON.parse(summary) as Record<string, unknown>;
    } catch {
      return undefined;
    }
  }
  if (!summary || typeof summary !== "object") return undefined;
  const record = summary as Record<string, unknown>;
  const raw = record[key] ?? record[key[0].toUpperCase() + key.slice(1)];
  return typeof raw === "number" ? raw : undefined;
}

function durationLabel(run: ScheduledTaskRun): string {
  if (!run.finished_at) return run.status === "running" ? "进行中" : "—";
  const elapsed = Date.parse(run.finished_at) - Date.parse(run.started_at);
  if (!Number.isFinite(elapsed) || elapsed < 0) return "—";
  return elapsed < 1000 ? `${elapsed} ms` : `${(elapsed / 1000).toFixed(1)} s`;
}

function nextRunLabel(value: string | null | undefined): string {
  if (!value) return "未安排";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "未安排";
  const now = new Date();
  const time = date.toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  if (date.toDateString() === now.toDateString()) return time;
  return `${date.getMonth() + 1}/${date.getDate()} ${time}`;
}

function RunSummary({ run }: { run: ScheduledTaskRun }) {
  if (run.task_key === recalcTaskKey) {
    const scanned = summaryValue(run, "scanned");
    const updated = summaryValue(run, "updated");
    const skipped = summaryValue(run, "skipped");
    const unknown = summaryValue(run, "unknown");
    const models = summaryValue(run, "models");
    const completed = summaryValue(run, "modelsCompleted");
    return (
      <div className="mt-1 flex flex-col gap-0.5">
        <p className="muted text-xs">
          扫描 {scanned ?? "—"} · 更新 {updated ?? "—"} · 跳过 {skipped ?? "—"} · 未知{" "}
          {unknown ?? "—"}
          {models !== undefined ? ` · ${completed ?? 0}/${models} 模型完成` : ""}
        </p>
        {run.error ? <p className="field-error text-xs">{run.error}</p> : null}
      </div>
    );
  }
  const subscriptions = summaryValue(run, "subscriptions");
  const succeeded = summaryValue(run, "succeeded");
  const failed = summaryValue(run, "failed");
  const discovered = summaryValue(run, "discovered");
  const added = summaryValue(run, "added");
  const updated = summaryValue(run, "updated");
  const missing = summaryValue(run, "missing");
  const rejected = summaryValue(run, "rejected");
  const hasCounts =
    subscriptions !== undefined ||
    succeeded !== undefined ||
    failed !== undefined ||
    discovered !== undefined;
  if (!hasCounts && !run.error) return null;
  return (
    <div className="mt-1 flex flex-col gap-0.5">
      {hasCounts ? (
        <p className="muted text-xs">
          {subscriptions !== undefined && `订阅 ${subscriptions} · `}
          {succeeded !== undefined && `成功 ${succeeded} · `}
          {failed !== undefined && `失败 ${failed} · `}
          发现 {discovered ?? "—"} · 新增 {added ?? "—"} · 更新 {updated ?? "—"} · 缺失{" "}
          {missing ?? "—"} · 拒绝 {rejected ?? "—"}
        </p>
      ) : null}
      {run.error ? <p className="field-error text-xs">{run.error}</p> : null}
    </div>
  );
}

function RunTaskControl({
  task,
  label,
  busy,
  onRun,
}: {
  task: ScheduledTask;
  label: string;
  busy: boolean;
  onRun: (task: ScheduledTask) => void;
}) {
  const [open, setOpen] = useState(false);
  if (task.last_status === "running" || busy) {
    return <span className="muted px-2 text-xs">运行中</span>;
  }
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Tooltip content="立即运行" side="bottom">
        <Popover.Trigger asChild>
          <Button variant="secondary" ghost icon aria-label={`立即运行 ${label}`}>
            <Play size={14} aria-hidden="true" />
          </Button>
        </Popover.Trigger>
      </Tooltip>
      <Popover.Portal>
        <Popover.Content
          role="menu"
          aria-label={`${label} 操作`}
          side="bottom"
          align="end"
          sideOffset={6}
          className="task-run-menu"
        >
          <button
            type="button"
            role="menuitem"
            className="task-run-menu-item"
            onClick={() => {
              setOpen(false);
              onRun(task);
            }}
          >
            <Play size={13} aria-hidden="true" />
            立即运行
          </button>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

function RecalcRunControl({ onCreated }: { onCreated: () => void }) {
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const [allModels, setAllModels] = useState(true);
  const [modelIDs, setModelIDs] = useState("");
  const [fromAt, setFromAt] = useState("");
  const [toAt, setToAt] = useState("");
  const [force, setForce] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>();

  async function submit() {
    if (pending) return;
    const models = modelIDs
      .split(/[,\s]+/)
      .map((value) => value.trim())
      .filter(Boolean);
    if (!allModels && models.length === 0) {
      setError(new Error("请至少选择一个模型，或改为全部模型"));
      return;
    }
    if (fromAt && toAt && new Date(fromAt) >= new Date(toAt)) {
      setError(new Error("结束时间必须晚于开始时间"));
      return;
    }
    setPending(true);
    setError(undefined);
    try {
      await pricesApi.recalc({
        all_models: allModels,
        models: allModels ? undefined : models,
        from_at: fromAt ? new Date(fromAt).toISOString() : null,
        to_at: toAt ? new Date(toAt).toISOString() : null,
        force,
      });
      await client.invalidateQueries({ queryKey: queryKeys.recalcBatches });
      setOpen(false);
      onCreated();
    } catch (failure) {
      setError(failure);
    } finally {
      setPending(false);
    }
  }

  return (
    <Popover.Root
      open={open}
      onOpenChange={(next) => {
        if (!pending) setOpen(next);
      }}
    >
      <Tooltip content="立即运行" side="bottom">
        <Popover.Trigger asChild>
          <Button variant="secondary" ghost icon aria-label="立即运行 费用重算">
            <Play size={14} aria-hidden="true" />
          </Button>
        </Popover.Trigger>
      </Tooltip>
      <Popover.Portal>
        <Popover.Content
          role="group"
          aria-label="费用重算参数"
          side="bottom"
          align="end"
          sideOffset={6}
          className="task-run-menu task-recalc-menu"
        >
          <p className="font-medium">立即运行费用重算</p>
          <p className="muted text-xs">按当前价格时间轴创建批次；参数与价格页的重算面板一致。</p>
          <div className="flex items-center justify-between gap-3">
            <span>全部模型</span>
            <Switch
              checked={allModels}
              label="全部模型"
              onChange={setAllModels}
              disabled={pending}
            />
          </div>
          {!allModels && (
            <Field label="模型 ID" hint="多个模型用逗号或空格分隔">
              <input
                className="input rounded-xl"
                value={modelIDs}
                onChange={(event) => setModelIDs(event.target.value)}
                disabled={pending}
                placeholder="model-a, model-b"
              />
            </Field>
          )}
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="开始时间">
              <input
                className="input rounded-xl"
                type="datetime-local"
                value={fromAt}
                onChange={(event) => setFromAt(event.target.value)}
                disabled={pending}
              />
            </Field>
            <Field label="结束时间">
              <input
                className="input rounded-xl"
                type="datetime-local"
                value={toAt}
                onChange={(event) => setToAt(event.target.value)}
                disabled={pending}
              />
            </Field>
          </div>
          <div className="flex items-center justify-between gap-3">
            <span>强制重算</span>
            <Switch checked={force} label="强制重算" onChange={setForce} disabled={pending} />
          </div>
          {error ? <p className="field-error text-xs">{errorMessage(error)}</p> : null}
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setOpen(false)} disabled={pending}>
              取消
            </Button>
            <Button onClick={() => void submit()} disabled={pending}>
              {pending ? "创建中…" : "创建重算批次"}
            </Button>
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

function TaskList({
  tasks,
  selectedKey,
  subjectName,
  taskLabel,
  groupFor,
  triggerable,
  headingId,
  onSelect,
  onRun,
  onConfigure,
  onRecalcCreated,
  busy,
}: {
  tasks: ScheduledTask[];
  selectedKey?: string;
  subjectName: (task: ScheduledTask) => string;
  taskLabel: (task: ScheduledTask) => string;
  groupFor: (task: ScheduledTask) => string;
  triggerable: (task: ScheduledTask) => boolean;
  headingId: string;
  onSelect: (task: ScheduledTask) => void;
  onRun: (task: ScheduledTask) => void;
  onConfigure: (task: ScheduledTask) => void;
  onRecalcCreated: () => void;
  busy?: string;
}) {
  const { zone } = useBusinessTimezone();
  const groupLabels = [...new Set(tasks.map(groupFor))];
  const groups = groupLabels
    .map((label) => ({ label, tasks: tasks.filter((task) => groupFor(task) === label) }))
    .filter((group) => group.tasks.length > 0);
  function renderTask(task: ScheduledTask) {
    const selected = task.key === selectedKey;
    const systemTask = task.key === recalcTaskKey;
    const enabled = systemTask ? true : task.enabled;
    return (
      <li key={task.key}>
        <div
          className={`flex items-center gap-1 rounded-lg border px-1.5 py-1.5 transition-colors ${
            selected ? "border-[var(--accent)] bg-[var(--accent-soft)]" : "border-border"
          }`}
        >
          <button
            type="button"
            onClick={() => onSelect(task)}
            aria-current={selected ? "true" : undefined}
            className="min-w-0 flex-1 rounded-md px-2 py-1 text-left"
          >
            <span className="flex items-center gap-1.5">
              <Tooltip content={enabled ? "已启用" : "已停用"} side="top">
                <span
                  className="h-2 w-2 shrink-0 rounded-full"
                  role="img"
                  aria-label={enabled ? "已启用" : "已停用"}
                  style={{ background: enabled ? "var(--success)" : "var(--muted)" }}
                />
              </Tooltip>
              <span className="truncate text-sm font-medium">{taskLabel(task)}</span>
            </span>
            <Tooltip
              content={
                systemTask
                  ? "由模型归属更正或价格时间轴变更触发"
                  : enabled
                    ? `下次运行 ${formatTime(task.next_run_at)}`
                    : "已停用（无计划）"
              }
            >
              <span className="muted mt-1 block truncate text-xs">
                {subjectName(task)} ·{" "}
                {systemTask ? "按需触发" : cronLabel(task.cron_expression, zone)} ·{" "}
                {systemTask
                  ? "由更正或改价触发"
                  : enabled
                    ? nextRunLabel(task.next_run_at)
                    : "已停用"}
              </span>
            </Tooltip>
          </button>
          <div className="flex shrink-0 items-center gap-0.5">
            {!systemTask && (
              <Tooltip content="配置任务频率">
                <Button
                  variant="secondary"
                  ghost
                  icon
                  aria-label={`配置 ${taskLabel(task)} 频率`}
                  onClick={() => onConfigure(task)}
                >
                  <Settings2 size={14} aria-hidden="true" />
                </Button>
              </Tooltip>
            )}
            {triggerable(task) &&
              (systemTask ? (
                <RecalcRunControl onCreated={onRecalcCreated} />
              ) : (
                <RunTaskControl
                  task={task}
                  label={taskLabel(task)}
                  busy={Boolean(busy)}
                  onRun={onRun}
                />
              ))}
          </div>
        </div>
      </li>
    );
  }
  return (
    <section className="surface-card" aria-labelledby={headingId}>
      <div className="panel-heading pb-3">
        <div>
          <h2 id={headingId} className="text-sm">
            任务类型
          </h2>
          <p className="muted">共 {tasks.length} 个任务</p>
        </div>
      </div>
      <div className="px-4 pb-4">
        {tasks.length === 0 ? (
          <p className="muted text-sm">暂无持久化任务。</p>
        ) : (
          <div className="flex flex-col gap-3">
            {groups.map((group) => (
              <Fragment key={group.label}>
                <p className="muted px-2 text-[11px] font-medium">{group.label}</p>
                <ul className="flex flex-col gap-2" aria-label="计划任务列表">
                  {group.tasks.map(renderTask)}
                </ul>
              </Fragment>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}

function ExecutionRecords({
  tasks,
  selectedKey,
  subjectName,
  taskLabel,
  statusFilter,
  extraRuns,
  onStatusFilterChange,
  onSelectTask,
}: {
  tasks: ScheduledTask[];
  extraRuns: ScheduledTaskRun[];
  selectedKey?: string;
  subjectName: (task: ScheduledTask) => string;
  taskLabel: (task: ScheduledTask) => string;
  statusFilter: string;
  onStatusFilterChange: (value: string) => void;
  onSelectTask: (task: ScheduledTask | undefined) => void;
}) {
  const runs = useQuery({
    queryKey: queryKeys.scheduledTaskRunsAll,
    queryFn: ({ signal }) => scheduledTasksApi.allRuns(100, signal),
    refetchInterval: (query) =>
      query.state.data?.some((run) => run.status === "running") ? 5_000 : false,
  });
  const taskByKey = new Map(tasks.map((task) => [task.key, task]));
  const selected = selectedKey ? taskByKey.get(selectedKey) : undefined;
  const [page, setPage] = useState(1);
  const rows = [...(runs.data ?? []), ...extraRuns]
    .sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at))
    .filter(
      (run) =>
        (!selectedKey || run.task_key === selectedKey) &&
        (statusFilter === "all" || run.status === statusFilter),
    );
  const pages = Math.max(1, Math.ceil(rows.length / 10));
  const currentPage = Math.min(page, pages);
  const visibleRows = rows.slice((currentPage - 1) * 10, currentPage * 10);
  return (
    <section id="execution-records" className="surface-card" aria-labelledby="runs-heading">
      <div className="panel-heading">
        <div>
          <h2 id="runs-heading">执行记录</h2>
          <p className="muted">
            计划、手动或归属更正触发的最近记录；保留 30 天，页面最多展示最近 100 条。
          </p>
        </div>
        <div className="panel-controls">
          {selected && (
            <Button
              variant="secondary"
              onClick={() => {
                setPage(1);
                onSelectTask(undefined);
              }}
            >
              查看全部
            </Button>
          )}
          <div className="w-[150px] shrink-0">
            <Select
              label="执行记录状态筛选"
              value={statusFilter}
              options={[
                { value: "all", label: "全部状态" },
                { value: "succeeded", label: "成功" },
                { value: "failed", label: "失败" },
                { value: "running", label: "运行中" },
                { value: "cancelled", label: "已取消" },
              ]}
              onValueChange={(value) => {
                setPage(1);
                onStatusFilterChange(value);
              }}
            />
          </div>
        </div>
      </div>
      <div className="flex flex-col gap-3 px-5 pb-5">
        <div className="lg:hidden">
          <Select
            label="选择计划任务"
            value={selectedKey ?? ""}
            options={[
              { value: "", label: "全部任务" },
              ...tasks.map((task) => ({
                value: task.key,
                label: `${taskLabel(task)} · ${subjectName(task)}`,
              })),
            ]}
            onValueChange={(key) => {
              setPage(1);
              onSelectTask(tasks.find((row) => row.key === key));
            }}
          />
        </div>
        <p className="muted text-xs">
          共 {rows.length} 条 · 第 {currentPage}/{pages} 页
        </p>
        {runs.isPending ? (
          <Spinner label="正在加载执行记录" />
        ) : runs.isError ? (
          <p className="field-error">{errorMessage(runs.error) ?? "执行记录加载失败。"}</p>
        ) : rows.length === 0 ? (
          <p className="muted text-sm">当前筛选条件下暂无执行记录。</p>
        ) : (
          <ul className="flex flex-col gap-2" aria-label="计划任务执行记录">
            {visibleRows.map((run) => {
              const task = taskByKey.get(run.task_key);
              return (
                <li
                  key={run.id}
                  className="flex flex-col gap-2 rounded-lg border border-border bg-[var(--surface-raised)] p-3 lg:flex-row lg:items-start lg:justify-between"
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <strong className="text-sm">{task ? taskLabel(task) : run.task_key}</strong>
                      <span className="muted text-xs">{task ? subjectName(task) : "—"}</span>
                      <StatusBadge tone={statusTone[run.status] ?? "neutral"}>
                        {statusLabels[run.status] ?? run.status}
                      </StatusBadge>
                      <span className="badge badge-neutral">
                        {triggerLabels[run.trigger] ?? run.trigger}
                      </span>
                    </div>
                    <p className="muted mt-1 text-xs">
                      开始 {formatTime(run.started_at)} · 耗时 {durationLabel(run)}
                      {run.finished_at ? ` · 完成 ${formatTime(run.finished_at)}` : ""}
                    </p>
                    <RunSummary run={run} />
                    {run.task_key === recalcTaskKey && (
                      <Link
                        className="mt-1 inline-block text-xs"
                        to={`/system/tasks/recalc/${encodeURIComponent(run.id)}`}
                      >
                        查看进度
                      </Link>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
        <div className="flex items-center justify-between gap-3">
          <p className="muted text-xs">
            第 {currentPage}/{pages} 页
          </p>
          <div className="flex gap-2">
            <Button
              variant="secondary"
              disabled={currentPage <= 1}
              onClick={() => setPage(Math.max(1, currentPage - 1))}
            >
              上一页
            </Button>
            <Button
              variant="secondary"
              disabled={currentPage >= pages}
              onClick={() => setPage(Math.min(pages, currentPage + 1))}
            >
              下一页
            </Button>
          </div>
        </div>
      </div>
    </section>
  );
}

function ScheduleEditor({
  task,
  subject,
  onClose,
  onSaved,
}: {
  task: ScheduledTask;
  subject: string;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const [cron, setCron] = useState(task.cron_expression || "0 * * * *");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>();
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    setPending(true);
    setError(undefined);
    try {
      await scheduledTasksApi.schedule(task.key, cron.trim());
      await onSaved();
      onClose();
    } catch (failure) {
      setError(failure);
    } finally {
      setPending(false);
    }
  }
  return (
    <Editor
      title="任务频率设置"
      description={`${subject} 的 cron 频率会同步到对应代理订阅；计划槽位未到期时手动运行不会改变下一次计划时间；到期后手动运行会消费该槽位。`}
      onClose={onClose}
      pending={pending}
      dirty={cron !== (task.cron_expression || "0 * * * *")}
    >
      <form onSubmit={submit} className="flex flex-col gap-5">
        <fieldset disabled={pending} className="flex flex-col gap-5">
          <div>
            <p className="muted text-xs">任务 ID</p>
            <code className="mt-1 block break-all font-mono text-xs text-muted">{task.key}</code>
          </div>
          <fieldset className="field">
            <legend>执行频率</legend>
            <ScheduleControl value={cron} onChange={setCron} disabled={pending} />
          </fieldset>
          <FormError error={error} />
          <ActionGroup className="justify-end">
            <Button type="submit" disabled={pending}>
              {pending ? "保存中…" : "保存频率"}
            </Button>
          </ActionGroup>
        </fieldset>
      </form>
    </Editor>
  );
}

export function ScheduledTasksSection() {
  const client = useQueryClient();
  const [busy, setBusy] = useState<string>();
  const [feedback, setFeedback] = useState<string>();
  const [editing, setEditing] = useState<ScheduledTask>();
  const [selectedKey, setSelectedKey] = useState<string>();
  const [statusFilter, setStatusFilter] = useState("all");
  const tasks = useQuery({
    queryKey: queryKeys.scheduledTasks,
    queryFn: ({ signal }) => scheduledTasksApi.list(signal),
    refetchInterval: (query) =>
      query.state.data?.some((task) => task.last_status === "running") ? 5_000 : false,
  });
  const subscriptions = useQuery({
    queryKey: queryKeys.proxySubscriptions,
    queryFn: ({ signal }) => proxySubscriptionsApi.list(signal),
  });
  const planTasks = useQuery({
    queryKey: queryKeys.planTasks,
    queryFn: ({ signal }) => planTasksApi.list(signal),
  });
  const recalcBatches = useQuery({
    queryKey: queryKeys.recalcBatches,
    queryFn: ({ signal }) => pricesApi.recalcBatches(signal),
    refetchInterval: (query) =>
      query.state.data?.some((batch) => batch.status === "queued" || batch.status === "running")
        ? 3000
        : false,
  });
  const planTaskFor = (task: ScheduledTask): PlanTaskType | undefined =>
    planTasks.data?.find((plan) => plan.task_type === task.kind);
  const taskLabel = (task: ScheduledTask): string => planTaskFor(task)?.label ?? task.key;
  const groupFor = (task: ScheduledTask): string =>
    planTaskFor(task)?.group_label ?? planTaskFor(task)?.group_key ?? "";
  const triggerable = (task: ScheduledTask): boolean => planTaskFor(task)?.triggerable ?? false;
  const subjectName = (task: ScheduledTask): string => {
    if (task.key === recalcTaskKey) return groupFor(task);
    if (task.kind === "retention.prune" || task.kind === "prices.snapshot.refresh") return "系统";
    if (!task.subject_id) return "全部订阅";
    return subscriptions.data?.find((row) => row.id === task.subject_id)?.name ?? task.subject_id;
  };
  const rows = [...(tasks.data ?? []), recalcTask];
  const extraRuns = (recalcBatches.data ?? []).map(recalcRun);
  const selected = selectedKey ? rows.find((task) => task.key === selectedKey) : undefined;
  const activeKey = selected?.key;
  async function refreshQueries(taskKey?: string) {
    const invalidations = [
      client.invalidateQueries({ queryKey: queryKeys.scheduledTasks }),
      client.invalidateQueries({ queryKey: queryKeys.scheduledTaskRunsAll }),
      client.invalidateQueries({ queryKey: queryKeys.proxySubscriptions }),
      client.invalidateQueries({ queryKey: queryKeys.egressProxies }),
      client.invalidateQueries({ queryKey: queryKeys.recalcBatches }),
    ];
    if (taskKey)
      invalidations.push(
        client.invalidateQueries({ queryKey: queryKeys.scheduledTaskRuns(taskKey) }),
      );
    await Promise.all(invalidations);
  }
  async function run(task: ScheduledTask) {
    if (busy) return;
    setBusy(task.key);
    setFeedback(undefined);
    try {
      const result = await scheduledTasksApi.run(task.key);
      await refreshQueries(task.key);
      setFeedback(
        result.run.status === "failed"
          ? `手动运行失败：${result.run.error ?? "请查看执行记录。"}`
          : `手动运行完成：${subjectName(task)}。`,
      );
    } catch (failure) {
      await refreshQueries(task.key);
      setFeedback(errorMessage(failure) ?? "运行失败，请重试。");
    } finally {
      setBusy(undefined);
    }
  }
  return (
    <div className="grid gap-4 lg:grid-cols-[300px_minmax(0,1fr)]">
      <div className="hidden lg:block">
        {tasks.isSuccess && (
          <TaskList
            tasks={rows}
            selectedKey={activeKey}
            subjectName={subjectName}
            taskLabel={taskLabel}
            groupFor={groupFor}
            triggerable={triggerable}
            headingId="tasks-heading-desktop"
            onSelect={(task) => setSelectedKey(selectedKey === task.key ? undefined : task.key)}
            onRun={(task) => void run(task)}
            onConfigure={setEditing}
            onRecalcCreated={() => {
              void refreshQueries();
              setFeedback("已创建费用重算批次。");
            }}
            busy={busy}
          />
        )}
      </div>
      <div className="flex flex-col gap-4">
        {tasks.isPending ? (
          <section className="surface-card">
            <div className="px-5 py-6">
              <Spinner label="正在加载计划任务" />
            </div>
          </section>
        ) : tasks.isError ? (
          <section className="surface-card">
            <div className="px-5 py-6">
              <p className="field-error">{errorMessage(tasks.error) ?? "计划任务加载失败。"}</p>
              <Button variant="secondary" onClick={() => void tasks.refetch()}>
                重试
              </Button>
            </div>
          </section>
        ) : (
          <ExecutionRecords
            key={activeKey ?? "all"}
            tasks={rows}
            selectedKey={activeKey}
            subjectName={subjectName}
            taskLabel={taskLabel}
            statusFilter={statusFilter}
            extraRuns={extraRuns}
            onStatusFilterChange={setStatusFilter}
            onSelectTask={(task) => setSelectedKey(task?.key)}
          />
        )}
        <div className="lg:hidden">
          {tasks.isSuccess && (
            <TaskList
              tasks={rows}
              selectedKey={activeKey}
              subjectName={subjectName}
              taskLabel={taskLabel}
              groupFor={groupFor}
              triggerable={triggerable}
              headingId="tasks-heading-mobile"
              onSelect={(task) => setSelectedKey(selectedKey === task.key ? undefined : task.key)}
              onRun={(task) => void run(task)}
              onConfigure={setEditing}
              onRecalcCreated={() => {
                void refreshQueries();
                setFeedback("已创建费用重算批次。");
              }}
              busy={busy}
            />
          )}
        </div>
        {feedback && (
          <p role="status" className="text-sm">
            {feedback}
          </p>
        )}
      </div>
      {editing && (
        <ScheduleEditor
          task={editing}
          subject={subjectName(editing)}
          onClose={() => setEditing(undefined)}
          onSaved={async () => {
            await refreshQueries(editing.key);
            setFeedback(`已更新 ${subjectName(editing)} 的执行频率。`);
          }}
        />
      )}
    </div>
  );
}
