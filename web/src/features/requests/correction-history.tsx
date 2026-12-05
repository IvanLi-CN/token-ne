import { type QueryClient, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { Button, ErrorState, Spinner, StatusBadge } from "../../components/primitives";
import { queryKeys } from "../../lib/query-client";
import { displayTime } from "../overview/usage";
import { type ModelAttributionCorrection, requestsApi } from "./api";

function invalidateCorrectionViews(client: QueryClient) {
  for (const key of [["requests"], ["overview"], ["stats"], ["usage"]]) {
    void client.invalidateQueries({ queryKey: key });
  }
}

function CorrectionItems({ id }: { id: string }) {
  const detail = useQuery({
    queryKey: queryKeys.modelAttributionCorrection(id),
    queryFn: ({ signal }) => requestsApi.correction(id, signal),
    retry: false,
  });
  if (detail.isPending) return <Spinner label="正在加载更正条目" />;
  if (detail.isError)
    return <ErrorState message={detail.error.message} onRetry={() => void detail.refetch()} />;
  const items = detail.data.items ?? [];
  return (
    <ul className="mt-2 space-y-1 text-xs">
      {items.map((item) => (
        <li key={item.event_id} className="break-all">
          <code>{item.event_id}</code>：{item.old_model ?? "未解析（回退请求名）"} →{" "}
          {item.new_model}
          ，费用 {item.old_cost ?? "null"} → {item.new_cost ?? "待重算"}
        </li>
      ))}
    </ul>
  );
}

function CorrectionRow({
  row,
  onChanged,
}: {
  row: ModelAttributionCorrection;
  onChanged: () => void;
}) {
  const client = useQueryClient();
  const [expanded, setExpanded] = useState(false);
  const [undoOpen, setUndoOpen] = useState(false);
  const undo = useMutation({
    mutationFn: () => requestsApi.undoCorrection(row.id),
    onSuccess: () => {
      setUndoOpen(false);
      invalidateCorrectionViews(client);
      onChanged();
    },
  });
  return (
    <li className="border-t border-[var(--border-quiet)] py-3 first:border-t-0 first:pt-0">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <StatusBadge tone={row.status === "applied" ? "success" : "neutral"}>
          {row.status === "applied" ? "已应用" : "已撤销"}
        </StatusBadge>
        <span className="muted text-xs">{displayTime(row.created_at)}</span>
        <span className="text-xs">{row.actor}</span>
        <span className="text-xs">
          {row.event_count} 条 → <code>{row.target_model}</code>
        </span>
        {row.recalc_batch_id && (
          <Link
            className="text-xs"
            to={`/system/tasks/recalc/${encodeURIComponent(row.recalc_batch_id)}`}
          >
            重算任务
          </Link>
        )}
        <Button variant="secondary" onClick={() => setExpanded((value) => !value)}>
          {expanded ? "收起" : "详情"}
        </Button>
        {row.status === "applied" && (
          <Button variant="secondary" onClick={() => setUndoOpen(true)}>
            撤销
          </Button>
        )}
      </div>
      <p className="muted mt-1 text-xs">{row.reason}</p>
      {expanded && <CorrectionItems id={row.id} />}
      <ConfirmDialog
        open={undoOpen}
        onOpenChange={(open) => {
          if (!undo.isPending) setUndoOpen(open);
        }}
        title="撤销这次模型归属更正？"
        description="会恢复每条记录的原系统模型，并按恢复模型在事件时点的价格重新计算费用；已保留的审计记录不会删除。"
        confirmLabel="确认撤销"
        pending={undo.isPending}
        error={undo.isError ? undo.error.message : undefined}
        onConfirm={() => undo.mutate()}
      />
    </li>
  );
}

export function CorrectionHistory({ onChanged }: { onChanged: () => void }) {
  const [cursor, setCursor] = useState<string | null>(null);
  const list = useQuery({
    queryKey: [...queryKeys.modelAttributionCorrections(), cursor],
    queryFn: ({ signal }) => requestsApi.corrections({}, cursor, signal),
    retry: false,
  });
  const rows = list.data?.data ?? [];
  return (
    <section className="surface-card" aria-labelledby="correction-history">
      <div className="panel-heading">
        <div>
          <h2 id="correction-history">更正记录</h2>
          <p className="muted">模型归属更正按批次审计，可整批撤销。</p>
        </div>
      </div>
      <div className="px-4 pb-6 sm:px-6">
        {list.isPending ? (
          <Spinner label="正在加载更正记录" />
        ) : list.isError ? (
          <ErrorState message={list.error.message} onRetry={() => void list.refetch()} />
        ) : rows.length === 0 ? (
          <p className="muted text-sm">暂无更正记录。</p>
        ) : (
          <ul>
            {rows.map((row) => (
              <CorrectionRow key={row.id} row={row} onChanged={onChanged} />
            ))}
          </ul>
        )}
        {(cursor || list.data?.next_cursor) && (
          <div className="mt-3 flex gap-2">
            {cursor && (
              <Button variant="secondary" onClick={() => setCursor(null)}>
                第一页
              </Button>
            )}
            {list.data?.next_cursor && (
              <Button variant="secondary" onClick={() => setCursor(list.data?.next_cursor ?? null)}>
                下一页
              </Button>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
