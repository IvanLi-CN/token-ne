import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { FieldFailure } from "../../components/field-errors";
import { Button, StatusBadge } from "../../components/primitives";
import { pricesApi, type RecalcBatch } from "../../lib/api";
import { formatTime } from "../../lib/format";
import { errorMessage } from "../models/management";

const statusTone = {
  queued: "neutral",
  running: "warning",
  completed: "success",
  failed: "error",
  cancelled: "neutral",
} as const;

function batchTone(batch: RecalcBatch) {
  return statusTone[batch.status as keyof typeof statusTone] ?? "neutral";
}

function progress(batch: RecalcBatch) {
  const jobs = batch.jobs ?? [];
  return jobs.reduce(
    (acc, job) => ({
      scanned: acc.scanned + job.scanned,
      updated: acc.updated + job.updated,
      skipped: acc.skipped + job.skipped,
      unknown: acc.unknown + job.unknown,
    }),
    { scanned: 0, updated: 0, skipped: 0, unknown: 0 },
  );
}

export function RecalcPanel() {
  const client = useQueryClient();
  const batches = useQuery({
    queryKey: ["pricing-recalc-batches"],
    queryFn: ({ signal }) => pricesApi.recalcBatches(signal),
    refetchInterval: (query) =>
      query.state.data?.some((batch) => batch.status === "queued" || batch.status === "running")
        ? 3000
        : false,
  });
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>();
  const recent = (batches.data ?? []).slice(0, 5);

  async function refresh() {
    await client.invalidateQueries({ queryKey: ["pricing-recalc-batches"] });
  }

  async function runAll() {
    if (pending) return;
    setPending(true);
    setError(undefined);
    try {
      await pricesApi.recalc({ all_models: true });
      setConfirmOpen(false);
      await refresh();
    } catch (failure) {
      setError(failure);
    } finally {
      setPending(false);
    }
  }

  async function cancel(id: string) {
    if (pending) return;
    setPending(true);
    setError(undefined);
    try {
      await pricesApi.cancelRecalc(id);
      await refresh();
    } catch (failure) {
      setError(failure);
    } finally {
      setPending(false);
    }
  }

  async function retry(id: string) {
    if (pending) return;
    setPending(true);
    setError(undefined);
    try {
      await pricesApi.retryRecalc(id);
      await refresh();
    } catch (failure) {
      setError(failure);
    } finally {
      setPending(false);
    }
  }

  return (
    <section className="surface-card p-5">
      <div className="panel-heading">
        <div>
          <h2>历史费用重算</h2>
          <p className="muted">
            手动时间轴调整会自动排队重算受影响的网关用量；这里可以查看批次、取消或重试。导入历史默认不自动重算。
          </p>
        </div>
        <Button className="rounded-xl" onClick={() => setConfirmOpen(true)} disabled={pending}>
          全量重算
        </Button>
      </div>
      {batches.isError && (
        <div className="flex flex-col gap-2">
          <FieldFailure error={errorMessage(batches.error)} />
          <Button variant="secondary" onClick={() => void batches.refetch()}>
            重试
          </Button>
        </div>
      )}
      <FieldFailure error={errorMessage(error)} />
      <div className="mt-4 flex flex-col gap-3">
        {recent.length === 0 && !batches.isPending && (
          <p className="muted text-sm">暂无重算批次。修改时间轴后会自动出现，也可以全量重算。</p>
        )}
        {recent.map((batch) => {
          const totals = progress(batch);
          const active = batch.status === "queued" || batch.status === "running";
          return (
            <div key={batch.id} className="rounded-xl border border-[var(--border)] p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <StatusBadge tone={batchTone(batch)}>
                    {batch.status === "queued"
                      ? "排队中"
                      : batch.status === "running"
                        ? "运行中"
                        : batch.status === "completed"
                          ? "已完成"
                          : batch.status === "failed"
                            ? "失败"
                            : "已取消"}
                  </StatusBadge>
                  <code className="text-xs">{batch.id.slice(0, 8)}</code>
                  <span className="muted text-xs">
                    {batch.origin === "auto" ? "自动" : "手动"} · {formatTime(batch.created_at)}
                  </span>
                  {batch.all_models && <span className="muted text-xs">全部模型</span>}
                  {!batch.all_models && batch.requested_models.length > 0 && (
                    <span className="muted text-xs">{batch.requested_models.join(", ")}</span>
                  )}
                </div>
                <div className="flex flex-wrap gap-2">
                  {active && (
                    <Button
                      variant="secondary"
                      onClick={() => void cancel(batch.id)}
                      disabled={pending}
                    >
                      取消
                    </Button>
                  )}
                  {(batch.status === "failed" || batch.status === "cancelled") && (
                    <Button
                      variant="secondary"
                      onClick={() => void retry(batch.id)}
                      disabled={pending}
                    >
                      重试
                    </Button>
                  )}
                </div>
              </div>
              <div className="muted mt-2 flex flex-wrap gap-3 text-xs">
                <span>扫描 {totals.scanned}</span>
                <span>更新 {totals.updated}</span>
                <span>跳过 {totals.skipped}</span>
                <span>未知 {totals.unknown}</span>
                {(batch.jobs ?? []).length > 0 && (
                  <span>
                    {batch.jobs?.filter((job) => job.status === "completed").length ?? 0}/
                    {batch.jobs?.length ?? 0} 模型完成
                  </span>
                )}
              </div>
              {batch.jobs?.some((job) => job.error) && (
                <p className="mt-2 text-xs text-[var(--error)]">
                  {batch.jobs.find((job) => job.error)?.error}
                </p>
              )}
              {batch.jobs && batch.jobs.length > 0 && (
                <div className="mt-2 max-h-40 overflow-auto">
                  {batch.jobs.map((job) => (
                    <div
                      key={job.id}
                      className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border)] py-1 text-xs"
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <code>{job.model_id}</code>
                        <span className="muted">
                          {job.status}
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
              {batch.jobs?.some((job) => job.segments?.length) && (
                <details className="mt-2">
                  <summary className="cursor-pointer text-xs text-[var(--muted)]">
                    查看区段结果
                  </summary>
                  <div className="mt-2 flex flex-col gap-1">
                    {batch.jobs.flatMap((job) =>
                      (job.segments ?? []).map((segment) => (
                        <div key={segment.id} className="muted flex flex-wrap gap-2 text-[11px]">
                          <span>{job.model_id}</span>
                          <span>
                            {formatTime(segment.valid_from)} →{" "}
                            {segment.valid_to ? formatTime(segment.valid_to) : "开放"}
                          </span>
                          <span>
                            扫 {segment.scanned} / 改 {segment.updated} / 跳 {segment.skipped} /
                            未知 {segment.unknown}
                          </span>
                        </div>
                      )),
                    )}
                  </div>
                </details>
              )}
            </div>
          );
        })}
      </div>
      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={(open) => {
          if (!pending) {
            setConfirmOpen(open);
            setError(undefined);
          }
        }}
        title="重算全部模型的历史费用？"
        description="会为所有模型排队重算网关来源的用量，按当前价格时间轴重新计算 cost_usd 与 price_revision_id。导入历史不在范围内。"
        pending={pending}
        error={errorMessage(error)}
        confirmLabel="确认全量重算"
        onConfirm={() => void runAll()}
      />
    </section>
  );
}
