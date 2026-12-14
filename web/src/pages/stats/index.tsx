import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useSearchParams } from "react-router";
import { Button, ErrorState, PageTitle, Spinner } from "../../components/primitives";
import { Select } from "../../components/select";
import {
  applyTimeRange,
  RangeControl,
  rangeWindow,
  type TimeRange,
  timeRangeFromParams,
  type Window,
} from "../../features/overview/time-range";
import { usageApi } from "../../features/overview/usage";
import { latestWindow } from "../../features/stats/derive";
import { ModelRanking } from "../../features/stats/model-ranking";
import { QualityPanel } from "../../features/stats/quality";
import { ReasoningEffortTable } from "../../features/stats/reasoning-effort";
import { SourceTable } from "../../features/stats/source-table";
import { EmptyRange, SummaryMetrics } from "../../features/stats/summary";
import { TokenComposition } from "../../features/stats/token-composition";
import { queryKeys } from "../../lib/query-client";

const polling = { refetchInterval: 60_000, refetchIntervalInBackground: false };
const defaultRange: TimeRange = { preset: "全部历史" };

export default function StatsPage({ embedded = false }: { embedded?: boolean }) {
  const [params, setParams] = useSearchParams();
  const rangeParam = params.get("range");
  const range = timeRangeFromParams(params, defaultRange);
  const setRange = (next: TimeRange) =>
    setParams((current) => applyTimeRange(current, next), { replace: true });
  useEffect(() => {
    if (!rangeParam)
      setParams((current) => applyTimeRange(current, defaultRange), { replace: true });
  }, [rangeParam, setParams]);
  const [source, setSource] = useState("");
  const window = rangeWindow(range);
  // The equal-length window immediately before the selected one.
  const windowFrom = Date.parse(window.from);
  const baselineWindow: Window = {
    from: new Date(windowFrom - (Date.parse(window.to) - windowFrom)).toISOString(),
    to: window.from,
  };
  // Key on the range value, never the computed window: `rangeWindow` reads the
  // clock, so a window-derived key would change on every render and refetch forever.
  const filter = { range, source };

  const summary = useQuery({
    queryKey: queryKeys.stats({ ...filter, part: "summary" }),
    queryFn: ({ signal }) => usageApi.overview(window, signal, source || null, true),
    ...polling,
  });
  const totals = summary.isSuccess ? summary.data : undefined;
  const hasData = (totals?.requests ?? 0) > 0;
  const baseline = useQuery({
    queryKey: queryKeys.stats({ ...filter, part: "baseline" }),
    queryFn: ({ signal }) => usageApi.overview(baselineWindow, signal, source || null, true),
    enabled: hasData,
    ...polling,
  });
  const models = useQuery({
    queryKey: queryKeys.stats({ ...filter, part: "model" }),
    queryFn: ({ signal }) => usageApi.breakdown(window, "model", signal, source || null, true),
    enabled: hasData,
    ...polling,
  });
  const efforts = useQuery({
    queryKey: queryKeys.stats({ ...filter, part: "reasoning_effort" }),
    queryFn: ({ signal }) => usageApi.rollups(window, "reasoning_effort", signal, 20),
    enabled: hasData && (!source || source === "gateway"),
    ...polling,
  });
  const sources = useQuery({
    queryKey: queryKeys.usageSources,
    queryFn: ({ signal }) => usageApi.sources(signal),
    ...polling,
  });

  const sourceRows = sources.data ?? [];
  const jump = latestWindow(sourceRows, source);

  return (
    <>
      {!embedded && <PageTitle title="统计" />}
      <section className="surface-card" aria-labelledby="stats-summary">
        <div className="panel-heading">
          <div>
            <h2 id="stats-summary">区间摘要</h2>
            <p className="muted">对比基线为紧邻所选区间之前、等长的窗口；基线无数据时显示 —。</p>
          </div>
          <div className="panel-controls">
            <Select
              label="来源"
              value={source}
              onValueChange={setSource}
              options={[
                { value: "", label: "全部来源" },
                ...sourceRows.map((row) => ({ value: row.source, label: row.source })),
              ]}
              disabled={!sources.isSuccess || sourceRows.length === 0}
            />
            <RangeControl range={range} onChange={setRange} />
          </div>
        </div>
        {summary.isPending ? (
          <div className="px-6 pb-6">
            <Spinner label="正在加载区间摘要" />
          </div>
        ) : summary.isError ? (
          <ErrorState
            title="区间摘要加载失败"
            message={summary.error.message}
            onRetry={() => void summary.refetch()}
          />
        ) : !hasData || !totals ? (
          <EmptyRange
            action={
              <Button
                variant="secondary"
                disabled={!jump}
                onClick={() => {
                  if (jump) setRange(jump);
                }}
              >
                查看最近有数据的区间
              </Button>
            }
          />
        ) : (
          <SummaryMetrics totals={totals} baseline={baseline.data} />
        )}
      </section>
      {hasData && totals ? (
        <>
          <section className="surface-card" aria-labelledby="stats-tokens">
            <div className="panel-heading">
              <h2 id="stats-tokens">Token 构成</h2>
            </div>
            <TokenComposition totals={totals} />
          </section>
          <section className="surface-card" aria-labelledby="stats-models">
            <div className="panel-heading">
              <div>
                <h2 id="stats-models">模型排名</h2>
                <p className="muted">按费用降序；费用含未知请求的行以「含未知」标注。</p>
              </div>
            </div>
            <div className="px-6 pb-6">
              <ModelRanking
                rows={models.data ?? []}
                loading={models.isPending}
                error={models.isError ? models.error.message : undefined}
                onRetry={() => void models.refetch()}
              />
            </div>
          </section>
          {!source || source === "gateway" ? (
            <section className="surface-card" aria-labelledby="stats-reasoning">
              <div className="panel-heading">
                <div>
                  <h2 id="stats-reasoning">思考等级（网关）</h2>
                  <p className="muted">
                    来自长期小时汇总；只含网关来源与已结束的整点，当前这一小时由上方摘要覆盖。
                  </p>
                </div>
              </div>
              <div className="px-6 pb-6">
                <ReasoningEffortTable
                  rows={efforts.data ?? []}
                  loading={efforts.isPending}
                  error={efforts.isError ? efforts.error.message : undefined}
                  onRetry={() => void efforts.refetch()}
                />
              </div>
            </section>
          ) : null}
          <section className="surface-card" aria-labelledby="stats-quality">
            <div className="panel-heading">
              <div>
                <h2 id="stats-quality">质量</h2>
                <p className="muted">接口只提供成功与失败计数，不拆分 outcome 明细。</p>
              </div>
            </div>
            <QualityPanel totals={totals} />
          </section>
          <section className="surface-card" aria-labelledby="stats-sources">
            <div className="panel-heading">
              <div>
                <h2 id="stats-sources">来源对比</h2>
                <p className="muted">点击一行即可把该来源设为本页过滤条件。</p>
              </div>
              {source ? (
                <Button variant="secondary" onClick={() => setSource("")}>
                  清除来源过滤
                </Button>
              ) : null}
            </div>
            <div className="px-6 pb-6">
              <SourceTable
                rows={sourceRows}
                loading={sources.isPending}
                error={sources.isError ? sources.error.message : undefined}
                onRetry={() => void sources.refetch()}
                selected={source}
                onSelect={setSource}
              />
            </div>
          </section>
        </>
      ) : null}
    </>
  );
}
