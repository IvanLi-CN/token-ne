import { type Column, DataTable } from "../../components/data-table";
import type { UsageGroup } from "../overview/usage";
import { displayMoney, displayNumber } from "../overview/usage";
import { formatRate, formatUnitCost, shareOf } from "./derive";

type RankedModel = { row: UsageGroup; costShare: number | null };

export function ModelRanking({
  rows,
  loading,
  error,
  onRetry,
}: {
  rows: UsageGroup[];
  loading: boolean;
  error?: string;
  onRetry: () => void;
}) {
  const totalCost = rows.reduce((sum, row) => sum + (row.cost_usd ?? 0), 0);
  // Descending by cost, with unknown-cost rows last: ordering them as 0 would
  // place a model whose cost is simply unreported among the cheapest.
  const ranked: RankedModel[] = rows
    .map((row) => ({
      row,
      costShare: row.cost_usd == null || totalCost === 0 ? null : row.cost_usd / totalCost,
    }))
    .sort((left, right) => {
      if (left.row.cost_usd == null) return right.row.cost_usd == null ? 0 : 1;
      if (right.row.cost_usd == null) return -1;
      return right.row.cost_usd - left.row.cost_usd;
    });
  const columns: Column<RankedModel>[] = [
    { key: "model", header: "模型", cell: ({ row }) => row.key },
    {
      key: "requests",
      header: "请求数",
      cell: ({ row }) => <span className="tabular-nums">{displayNumber(row.requests)}</span>,
    },
    {
      key: "tokens",
      header: "Token",
      cell: ({ row }) => <span className="tabular-nums">{displayNumber(row.total_tokens)}</span>,
    },
    {
      key: "cache",
      header: "缓存占比",
      cell: ({ row }) => (
        <span className="tabular-nums">
          {formatRate(shareOf(row.cached_input_tokens, row.input_tokens))}
        </span>
      ),
    },
    {
      key: "cost",
      header: "费用",
      cell: ({ row }) => (
        <span className="tabular-nums">
          {displayMoney(row.cost_usd)}
          {(row.cost_unknown_requests ?? 0) > 0 ? (
            <span className="muted ml-2 text-xs">含未知</span>
          ) : null}
        </span>
      ),
    },
    {
      key: "unit",
      header: "$/1M",
      cell: ({ row }) => (
        <span className="tabular-nums">{formatUnitCost(row.cost_per_million_tokens)}</span>
      ),
    },
    {
      key: "share",
      header: "占比",
      cell: ({ costShare }) => <span className="tabular-nums">{formatRate(costShare)}</span>,
    },
  ];
  return (
    <DataTable
      caption="模型排名"
      columns={columns}
      rows={ranked}
      rowKey={({ row }) => row.key}
      loading={loading}
      error={error}
      onRetry={onRetry}
      emptyTitle="该区间没有模型用量"
      emptyDescription="当前区间与来源过滤下没有请求。"
    />
  );
}
