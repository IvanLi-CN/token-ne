import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { DataTable } from "../../components/data-table";
import { FieldFailure } from "../../components/field-errors";
import { Button, EmptyState, ErrorState, Spinner } from "../../components/primitives";
import { type PriceQuote, pricesApi } from "../../lib/api";
import { queryKeys } from "../../lib/query-client";
import { Editor, errorMessage } from "../models/management";
import { BillingCell } from "../prices/presentation";

export function PriceSnapshotDrawer({
  snapshotId,
  onClose,
  onApplied,
}: {
  snapshotId: string;
  onClose: () => void;
  onApplied: () => Promise<void>;
}) {
  const client = useQueryClient();
  const updates = useQuery({
    queryKey: queryKeys.priceSnapshotUpdates(snapshotId),
    queryFn: ({ signal }) => pricesApi.snapshotUpdates(snapshotId, signal),
  });
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>();
  const seeded = useRef(false);
  const appliedIDs = new Set(updates.data?.applied_quote_ids ?? []);

  useEffect(() => {
    if (!updates.data) return;
    const applied = new Set(updates.data.applied_quote_ids);
    setSelected((current) => new Set([...current].filter((id) => !applied.has(id))));
    if (seeded.current) return;
    seeded.current = true;
    setSelected(
      new Set(
        updates.data.items
          .filter((quote) => quote.proposed != null && !applied.has(quote.id))
          .map((quote) => quote.id),
      ),
    );
  }, [updates.data]);

  async function apply() {
    if (!updates.data || selected.size === 0 || pending) return;
    setPending(true);
    setError(undefined);
    try {
      await pricesApi.applySnapshot(snapshotId, { quote_ids: [...selected] });
      await Promise.all([
        client.invalidateQueries({ queryKey: queryKeys.priceSnapshotState }),
        client.invalidateQueries({ queryKey: ["price-ledgers"] }),
        client.invalidateQueries({ queryKey: queryKeys.models }),
        client.invalidateQueries({ queryKey: queryKeys.recalcBatches }),
        client.invalidateQueries({ queryKey: ["price-timeline"] }),
        client.invalidateQueries({ queryKey: ["price-source-catalog"] }),
      ]);
      await onApplied();
      onClose();
    } catch (failure) {
      setError(failure);
    } finally {
      setPending(false);
    }
  }

  async function dismiss() {
    if (pending) return;
    setPending(true);
    setError(undefined);
    try {
      await pricesApi.dismissSnapshot(snapshotId);
      await client.invalidateQueries({ queryKey: queryKeys.priceSnapshotState });
      onClose();
    } catch (failure) {
      setError(failure);
    } finally {
      setPending(false);
    }
  }

  function toggle(quote: PriceQuote) {
    const next = new Set(selected);
    if (next.has(quote.id)) next.delete(quote.id);
    else next.add(quote.id);
    setSelected(next);
  }

  return (
    <Editor
      title="确认价格更新"
      description="只列出开启同步、未锁定且有价格变化的全局模型；默认全选，取消勾选的行保持当前价格。"
      drawer
      pending={pending}
      onClose={onClose}
    >
      {updates.isPending ? (
        <Spinner label="正在加载价格更新" />
      ) : updates.isError ? (
        <ErrorState
          message={errorMessage(updates.error) ?? "价格更新加载失败"}
          onRetry={() => void updates.refetch()}
        />
      ) : updates.data.items.length === 0 ? (
        <EmptyState title="没有待批准的价格更新">当前快照没有可应用的同步模型价格变化。</EmptyState>
      ) : (
        <div className="grid gap-4">
          <DataTable
            caption="价格更新候选"
            captionHidden
            rows={updates.data.items}
            rowKey={(quote) => quote.id}
            columns={[
              {
                key: "select",
                header: "更新",
                cell: (quote) => (
                  <input
                    type="checkbox"
                    aria-label={`选择 ${quote.ledger_name || quote.ledger_id}`}
                    checked={selected.has(quote.id) && !appliedIDs.has(quote.id)}
                    disabled={pending || quote.proposed == null || appliedIDs.has(quote.id)}
                    onChange={() => toggle(quote)}
                  />
                ),
              },
              {
                key: "target",
                header: "价格台账",
                cell: (quote) => (
                  <div>
                    <code>{quote.ledger_name || quote.ledger_id}</code>
                    {quote.source_model_id && (
                      <div className="muted text-xs">来源模型 {quote.source_model_id}</div>
                    )}
                  </div>
                ),
              },
              {
                key: "current",
                header: "当前价",
                cell: (quote) => <BillingCell billing={quote.current} />,
              },
              {
                key: "proposed",
                header: "快照价",
                cell: (quote) => <BillingCell billing={quote.proposed} />,
              },
            ]}
          />
          <FieldFailure error={error} />
          <div className="flex flex-wrap items-center gap-3">
            <Button disabled={pending || selected.size === 0} onClick={() => void apply()}>
              {pending ? "应用中…" : `应用选中价格（${selected.size}）`}
            </Button>
            <Button variant="secondary" disabled={pending} onClick={() => void dismiss()}>
              忽略本次更新
            </Button>
            <span className="muted text-xs">应用后历史价格与历史费用不会被改写。</span>
          </div>
        </div>
      )}
    </Editor>
  );
}
