import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import { StatusBadge } from "../../components/primitives";
import { pricesApi, type RecalcBatch } from "../../lib/api";
import { formatTime } from "../../lib/format";
import { queryKeys } from "../../lib/query-client";
import { recalcStatusLabel, recalcStatusTone, recalcTotals } from "../prices/recalc-progress";

const originLabel: Record<string, string> = {
  auto: "自动",
  manual: "手动",
  correction: "归属更正",
};

function RecalcRow({ batch }: { batch: RecalcBatch }) {
  const totals = recalcTotals(batch);
  const jobs = batch.jobs ?? [];
  const completed = jobs.filter((job) => job.status === "completed").length;
  return (
    <li className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border)] px-3 py-2 text-sm">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <StatusBadge tone={recalcStatusTone[batch.status] ?? "neutral"}>
          {recalcStatusLabel[batch.status] ?? batch.status}
        </StatusBadge>
        <code className="text-xs">{batch.id.slice(0, 8)}</code>
        <span className="muted text-xs">
          {originLabel[batch.origin] ?? batch.origin} · {formatTime(batch.created_at)}
        </span>
        <span className="muted text-xs">
          扫描 {totals.scanned} · 更新 {totals.updated} · 未知 {totals.unknown}
          {jobs.length > 0 ? ` · ${completed}/${jobs.length} 模型完成` : ""}
        </span>
      </div>
      <Link className="text-xs" to={`/system/tasks/recalc/${encodeURIComponent(batch.id)}`}>
        查看进度
      </Link>
    </li>
  );
}

export function RecalcTasksSection() {
  const batches = useQuery({
    queryKey: queryKeys.recalcBatches,
    queryFn: ({ signal }) => pricesApi.recalcBatches(signal),
    refetchInterval: (query) =>
      query.state.data?.some((batch) => batch.status === "queued" || batch.status === "running")
        ? 3000
        : false,
  });
  const recent = (batches.data ?? []).slice(0, 5);
  return (
    <section className="surface-card" aria-labelledby="recalc-tasks-heading">
      <div className="panel-heading pb-3">
        <div>
          <h2 id="recalc-tasks-heading" className="text-sm">
            费用重算任务
          </h2>
          <p className="muted">模型归属更正和价格时间轴变更产生的后台重算批次。</p>
        </div>
      </div>
      <div className="px-4 pb-4">
        {batches.isPending ? (
          <p className="muted text-sm">正在加载重算任务…</p>
        ) : batches.isError ? (
          <p className="field-error">重算任务加载失败。</p>
        ) : recent.length === 0 ? (
          <p className="muted text-sm">暂无费用重算任务。</p>
        ) : (
          <ul className="flex flex-col gap-2">
            {recent.map((batch) => (
              <RecalcRow key={batch.id} batch={batch} />
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
