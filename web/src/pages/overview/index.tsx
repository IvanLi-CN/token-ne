import { useQuery } from "@tanstack/react-query";
import { Activity } from "lucide-react";
import { type CSSProperties, lazy, Suspense, useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { type Column, DataTable } from "../../components/data-table";
import { EmptyState, ErrorState, PageTitle, Spinner } from "../../components/primitives";
import { LiveView } from "../../features/live/page";
import { MetricControl } from "../../features/overview/metric-control";
import type { Metric } from "../../features/overview/metrics";
import {
  applyTimeRange,
  RangeControl,
  rangeWindow,
  type TimeRange,
  timeRangeFromParams,
} from "../../features/overview/time-range";
import {
  displayMoney,
  displayMs,
  displayNumber,
  type UsageGroup,
  usageApi,
} from "../../features/overview/usage";
import { requestsApi } from "../../features/requests/api";
import { fixedRecordColumns } from "../../features/requests/record-columns";
import { queryKeys } from "../../lib/query-client";
import { useBusinessTimezone } from "../../lib/timezone";
import { LiveModeSwitch } from "../live/controls";

const UsageTrend = lazy(() => import("../../features/overview/trend"));
const polling = { refetchInterval: 60_000, refetchIntervalInBackground: false };
const defaultRange: TimeRange = { preset: "今天" };
const groupColumns: Column<UsageGroup>[] = [
  { key: "key", header: "标识", cell: (row) => row.key },
  { key: "requests", header: "请求", cell: (row) => displayNumber(row.requests) },
  { key: "tokens", header: "Token", cell: (row) => displayNumber(row.total_tokens) },
  { key: "cost", header: "费用", cell: (row) => displayMoney(row.cost_usd) },
];

function Breakdown({
  range,
  group,
  useRollup,
}: {
  range: TimeRange;
  group: "model" | "upstream";
  useRollup: boolean;
}) {
  const query = useQuery({
    queryKey: [...queryKeys.overview(range), group, useRollup],
    queryFn: ({ signal }) => usageApi.breakdown(rangeWindow(range), group, signal, null, useRollup),
    ...polling,
  });
  const title = group === "model" ? "按模型" : "按上游";
  const hueByKey = useRef(new Map<string, number>());
  const rows = query.data ?? [];
  // Hues stick to a category key for the session; a new key takes the next
  // role, so a poll that reorders the table cannot repaint existing rows.
  const columns = groupColumns.map((column) =>
    column.key !== "key"
      ? column
      : {
          ...column,
          cell: (row: UsageGroup) => {
            let index = hueByKey.current.get(row.key);
            if (index === undefined) {
              index = hueByKey.current.size % 5;
              hueByKey.current.set(row.key, index);
            }
            const series = index + 1;
            return (
              <>
                <span
                  className="series-dot"
                  style={{ background: `var(--series-${series}, var(--primary))` }}
                  aria-hidden="true"
                />
                {row.key}
              </>
            );
          },
        },
  );
  return (
    <DataTable
      caption={title}
      columns={columns}
      rows={rows}
      rowKey={(row) => row.key}
      loading={query.isPending}
      error={query.error?.message}
      onRetry={() => void query.refetch()}
      emptyTitle={`${title}暂无数据`}
      emptyDescription="当前范围没有可归类的请求。"
    />
  );
}

function HistoricalOverview() {
  const { zone } = useBusinessTimezone();
  const [params, setParams] = useSearchParams();
  const rangeParam = params.get("range");
  const range = timeRangeFromParams(params, defaultRange);
  const setRange = (next: TimeRange) =>
    setParams((current) => applyTimeRange(current, next), { replace: true });
  useEffect(() => {
    if (!rangeParam)
      setParams((current) => applyTimeRange(current, defaultRange), { replace: true });
  }, [rangeParam, setParams]);
  const [metric, setMetric] = useState<Metric>("requests");
  const window = rangeWindow(range);
  const hours = (Date.parse(window.to) - Date.parse(window.from)) / 3_600_000;
  const interval = hours > 72 ? "1d" : hours > 6 ? "1h" : "5m";
  // Five-minute buckets have no rollup representation. The summary follows the
  // series so both read the same source; otherwise the KPIs come from rollups
  // while the trend comes from raw events and the page contradicts itself.
  const useRollup = interval !== "5m";
  const summary = useQuery({
    queryKey: [...queryKeys.overview(range), "summary", useRollup],
    queryFn: ({ signal }) => usageApi.overview(window, signal, null, useRollup),
    ...polling,
  });
  const series = useQuery({
    queryKey: [...queryKeys.overview(range), "series", useRollup],
    queryFn: ({ signal }) => usageApi.series(window, interval, signal, null, useRollup),
    ...polling,
  });
  const recent = useQuery({
    queryKey: [...queryKeys.requests(range), "recent"],
    queryFn: ({ signal }) => requestsApi.list(rangeWindow(range), null, signal, 5),
    ...polling,
  });
  const data = summary.isSuccess && summary.data.requests ? summary.data : undefined;
  const stats: Array<[string, string, string]> = [
    [
      "成功率",
      data?.success_rate == null ? "—" : `${displayNumber(data.success_rate * 100)}%`,
      "var(--success)",
    ],
    ["Token 用量", displayNumber(data?.total_tokens), "var(--series-2, var(--primary))"],
    ["费用", displayMoney(data?.cost_usd), "var(--series-3, var(--accent))"],
    ["P95 延迟", displayMs(data?.p95_latency_ms), "var(--series-4, var(--primary))"],
    ["P95 TTFT", displayMs(data?.p95_ttft_ms), "var(--series-5, var(--primary))"],
  ];
  return (
    <>
      <section className="surface-card" aria-labelledby="overview-activity">
        <div className="panel-heading">
          <h2 id="overview-activity">活动概览</h2>
          <div className="panel-controls">
            <MetricControl metric={metric} onChange={setMetric} />
            <RangeControl range={range} onChange={setRange} />
          </div>
        </div>
        {summary.isPending ? (
          <div className="px-6 pb-6">
            <Spinner label="正在加载活动概览" />
          </div>
        ) : summary.isError ? (
          <ErrorState
            title="活动概览加载失败"
            message={summary.error.message}
            onRetry={() => void summary.refetch()}
          />
        ) : (
          <div className="summary-body">
            <div className="summary-readout">
              <span className="section-label">{range.preset}请求量</span>
              <strong className="summary-value tabular-nums">
                {displayNumber(summary.data.requests)}
              </strong>
              <p>成功率、用量和分位延迟按所选时间范围统计。时间以浏览器所在时区显示。</p>
              <p className="muted text-xs">
                长期区间的 P95 延迟由小时直方图估算；短期区间使用原始样本。
              </p>
            </div>
            {series.isError ? (
              <ErrorState
                title="趋势加载失败"
                message={series.error.message}
                onRetry={() => void series.refetch()}
              />
            ) : !data ? (
              <div className="activity-empty">
                <Activity size={28} aria-hidden="true" />
                <h3>当前范围没有请求</h3>
                <p>可切换时间范围查看历史活动。</p>
              </div>
            ) : series.isPending ? (
              <Spinner label="正在加载用量趋势" />
            ) : series.data.length === 0 ? (
              <EmptyState title="当前范围没有趋势数据">可切换时间范围后重试。</EmptyState>
            ) : (
              <Suspense fallback={<Spinner label="正在加载趋势图" />}>
                <UsageTrend
                  points={series.data}
                  window={window}
                  interval={interval}
                  metric={metric}
                  timeZone={zone}
                />
              </Suspense>
            )}
          </div>
        )}
        <dl className="stats-strip stats-strip-tinted gap-y-3">
          {stats.map(([label, value, color]) => (
            <div key={label} style={{ "--stat-color": color } as CSSProperties}>
              <dt>{label}</dt>
              <dd className="whitespace-nowrap tabular-nums">{value}</dd>
            </div>
          ))}
        </dl>
      </section>
      <section className="surface-card" aria-labelledby="overview-breakdown">
        <div className="panel-heading">
          <h2 id="overview-breakdown">用量分布</h2>
        </div>
        <div className="grid items-start gap-4 px-6 pb-6 lg:grid-cols-2 [&>*]:min-w-0">
          <Breakdown range={range} group="model" useRollup={useRollup} />
          <Breakdown range={range} group="upstream" useRollup={useRollup} />
        </div>
      </section>
      <section className="surface-card" aria-labelledby="overview-recent">
        <div className="panel-heading">
          <h2 id="overview-recent">最近请求</h2>
          <Link className="button button-secondary" to="/live/records?mode=history">
            查看请求
          </Link>
        </div>
        <div className="px-6 pb-6">
          <DataTable
            caption="最近请求记录"
            captionHidden
            columns={fixedRecordColumns("requests", ["time", "model", "upstream", "status"])}
            rows={recent.data?.data ?? []}
            rowKey={(row) => row.event_id}
            loading={recent.isPending}
            error={recent.error?.message}
            onRetry={() => void recent.refetch()}
            emptyTitle="暂无近期记录"
          />
        </div>
      </section>
    </>
  );
}

export default function OverviewPage() {
  const [params, setParams] = useSearchParams();
  const scope = params.get("scope") === "history" ? "history" : "live";
  const setScope = (next: string) => {
    setParams(
      (current) => {
        const nextParams = new URLSearchParams(current);
        if (next === "live") nextParams.delete("scope");
        else nextParams.set("scope", "history");
        return nextParams;
      },
      { replace: true },
    );
  };
  return (
    <>
      <PageTitle title="总览" />
      <div className="live-page">
        <LiveModeSwitch
          label="总览范围"
          value={scope}
          options={[
            { value: "live", label: "实时" },
            { value: "history", label: "历史" },
          ]}
          onChange={setScope}
        />
        {scope === "live" ? <LiveView view="overview" /> : <HistoricalOverview />}
      </div>
    </>
  );
}
