import { useQuery } from "@tanstack/react-query";
import { Spinner, StatusBadge } from "../../components/primitives";
import { pricesApi, type RecalcBatch } from "../../lib/api";
import { formatTime } from "../../lib/format";

export const recalcStatusTone = {
  queued: "neutral",
  running: "warning",
  completed: "success",
  failed: "error",
  cancelled: "neutral",
} as const;

export const recalcStatusLabel = {
  queued: "排队中",
  running: "运行中",
  completed: "已完成",
  failed: "失败",
  cancelled: "已取消",
} as const;

const originLabel: Record<string, string> = {
  auto: "自动",
  manual: "手动",
  correction: "归属更正",
};

export function recalcTotals(batch: RecalcBatch) {
  return (batch.jobs ?? []).reduce(
    (acc, job) => ({
      scanned: acc.scanned + job.scanned,
      updated: acc.updated + job.updated,
      skipped: acc.skipped + job.skipped,
      unknown: acc.unknown + job.unknown,
    }),
    { scanned: 0, updated: 0, skipped: 0, unknown: 0 },
  );
}

export function RecalcBatchProgress({
  batchId,
  detail = false,
}: {
  batchId: string;
  detail?: boolean;
}) {
  const batch = useQuery({
    queryKey: ["pricing-recalc-batches", batchId],
    queryFn: ({ signal }) => pricesApi.recalcBatch(batchId, signal),
    refetchInterval: (query) => {
      const status = query.state.data?.status;
      return status === "queued" || status === "running" ? 2000 : false;
    },
  });
  if (batch.isPending) return <Spinner label="正在加载重算进度" />;
  if (batch.isError) return <p className="field-error">无法加载重算进度：{batch.error.message}</p>;
  const row = batch.data;
  const jobs = row.jobs ?? [];
  const completed = jobs.filter((job) => job.status === "completed").length;
  const percent =
    row.status === "completed"
      ? 100
      : jobs.length > 0
        ? Math.round((completed / jobs.length) * 100)
        : 0;
  const totals = recalcTotals(row);
  return (
    <div className="recalc-progress">
      <div className="flex flex-wrap items-center gap-2">
        <StatusBadge tone={recalcStatusTone[row.status] ?? "neutral"}>
          {recalcStatusLabel[row.status] ?? row.status}
        </StatusBadge>
        <code className="text-xs">{row.id.slice(0, 8)}</code>
        <span className="muted text-xs">
          {originLabel[row.origin] ?? row.origin} · {formatTime(row.created_at)}
        </span>
      </div>
      <div
        className="recalc-progress-track"
        role="progressbar"
        aria-label="费用重算进度"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
      >
        <span style={{ width: `${percent}%` }} />
      </div>
      <div className="muted flex flex-wrap gap-3 text-xs">
        <span>扫描 {totals.scanned}</span>
        <span>更新 {totals.updated}</span>
        <span>跳过 {totals.skipped}</span>
        <span>未知 {totals.unknown}</span>
        {jobs.length > 0 && (
          <span>
            {completed}/{jobs.length} 模型完成
          </span>
        )}
      </div>
      {jobs.some((job) => job.error) && (
        <p className="text-xs text-[var(--error)]">{jobs.find((job) => job.error)?.error}</p>
      )}
      {detail && jobs.length > 0 && (
        <div className="mt-3 flex flex-col gap-1">
          {jobs.map((job) => (
            <div
              key={job.id}
              className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border)] py-1 text-xs"
            >
              <div className="flex flex-wrap items-center gap-2">
                <code>{job.model_id}</code>
                <span className="muted">
                  {recalcStatusLabel[job.status as keyof typeof recalcStatusLabel] ?? job.status}
                  {job.segments?.length ? ` · ${job.segments.length} 区段` : ""}
                </span>
              </div>
              <span className="muted">
                扫 {job.scanned} / 改 {job.updated} / 跳 {job.skipped} / 未知 {job.unknown}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
