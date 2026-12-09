import { useCallback, useState } from "react";
import { useSearchParams } from "react-router";
import { PageTitle } from "../../components/primitives";
import { Tooltip } from "../../components/tooltip";
import { useFeature } from "../features/feature-switch";
import { LiveProvider } from "./context";
import type { LiveTopicSpec } from "./contract";
import { type ActivityMetric, type HeatmapMetric, HOUR } from "./derive";
import {
  ActivitySection,
  FreshnessSection,
  HeatmapSection,
  type KpiRange,
  KpiSection,
  LiveStatusStrip,
} from "./panels-overview";
import {
  ModelsSection,
  type RecordsFilterState,
  RecordsPreview,
  RecordsSection,
  WorkingSetSection,
} from "./panels-performance";
import {
  CoresSection,
  EgressSection,
  type ErrorScope,
  ErrorsSection,
  RejectionsSection,
  RoutingSection,
} from "./panels-signals";

type TimelineWindow = "5m" | "15m" | "1h";
const timelineWindows: readonly TimelineWindow[] = ["5m", "15m", "1h"];
type ConversationSort = "last_invocation" | "cost" | "tokens" | "created_at";
type RoutingWindow = "15m" | "1h" | "6h" | "24h";
type LiveView = "overview" | "conversations" | "records" | "insights" | "operations";

const liveViews: Array<{ id: LiveView; label: string; summary: string }> = [
  { id: "overview", label: "概览", summary: "当前 KPI、活动与在途" },
  { id: "conversations", label: "会话", summary: "完整工作集" },
  { id: "records", label: "记录", summary: "完整实时记录" },
  { id: "insights", label: "分析", summary: "模型性能、错误原因与热图" },
  { id: "operations", label: "运行态", summary: "数据链、路由、出站代理与核心" },
];

/** An absent or unknown value falls back to the default (REQ-LIVE-029). */
function readLiveParam<T extends string>(
  params: URLSearchParams,
  key: string,
  values: readonly T[],
  fallback: T,
): T {
  const raw = params.get(key);
  return values.find((value) => value === raw) ?? fallback;
}

const liveViewIds = liveViews.map((item) => item.id);
const kpiRanges: readonly KpiRange[] = ["today", "yesterday", "24h"];
const activityMetrics: readonly ActivityMetric[] = ["requests", "tokens", "cost", "network"];
const heatmapMetrics: readonly HeatmapMetric[] = ["requests", "tokens", "cost"];
const errorScopes: readonly ErrorScope[] = ["service", "client", "abort", "all"];
const routingWindows: readonly RoutingWindow[] = ["15m", "1h", "6h", "24h"];
const conversationSorts: readonly ConversationSort[] = [
  "last_invocation",
  "cost",
  "tokens",
  "created_at",
];

/**
 * `/live` (FR-28). The page owns every topic parameter so a control change is
 * one `setTopics` call: the engine reopens the single SSE channel and all
 * regions receive a fresh snapshot. Chart-only switches stay local.
 */
export default function LivePage() {
  // Filters, sort and the window controls are shareable state (REQ-LIVE-029),
  // so they derive from the router's search params instead of component state:
  // a copied URL, a refresh and Back/Forward restore the same filtered, sorted
  // list. A value equal to its default is dropped, so an untouched page keeps a
  // clean `/live` URL.
  const [searchParams, setSearchParams] = useSearchParams();
  const updateParams = useCallback(
    (changes: Record<string, string | null>) => {
      setSearchParams(
        (current) => {
          const next = new URLSearchParams(current);
          for (const [key, value] of Object.entries(changes)) {
            if (value === null || value === "") next.delete(key);
            else next.set(key, value);
          }
          return next;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );
  const setParam = (key: string, value: string, fallback: string) =>
    updateParams({ [key]: value === fallback ? null : value });

  const view = readLiveParam(searchParams, "view", liveViewIds, "overview");
  const kpiRange = readLiveParam(searchParams, "kpi_range", kpiRanges, "today");
  const activityMetric = readLiveParam(searchParams, "activity", activityMetrics, "requests");
  const heatmapMetric = readLiveParam(searchParams, "heatmap", heatmapMetrics, "requests");
  const errorScope = readLiveParam(searchParams, "error_scope", errorScopes, "service");
  const routingWindow = readLiveParam(searchParams, "routing_window", routingWindows, "1h");
  const conversationSort = readLiveParam(
    searchParams,
    "sort",
    conversationSorts,
    "last_invocation",
  );
  const terminalOnly = searchParams.get("terminal_only") === "1";
  // The records filter names stay the ones the topic contract already uses.
  const filters: RecordsFilterState = {
    model: searchParams.get("model") ?? "",
    resolved_model: searchParams.get("resolved_model") ?? "",
    upstream: searchParams.get("upstream") ?? "",
    status: searchParams.get("status") ?? "",
    downstream_key: searchParams.get("downstream_key") ?? "",
    source: searchParams.get("source") ?? "",
  };
  const timelineWindow = readLiveParam(searchParams, "timeline_window", timelineWindows, "15m");
  const [recordsLimit, setRecordsLimit] = useState<20 | 50 | 100>(50);
  const [conversationLimit, setConversationLimit] = useState(20);
  // The server defaults `to` to now, so a long-lived page keeps receiving new
  // buckets instead of freezing on the mount time.
  const [seriesFrom] = useState(() => Date.now() - 7 * 24 * HOUR);

  const topics: LiveTopicSpec[] = [
    { name: "live.summary", params: { range: kpiRange } },
    { name: "live.active" },
    { name: "live.records", params: { limit: recordsLimit, filters: { ...filters } } },
    {
      name: "live.conversations",
      params: { limit: conversationLimit, sort: conversationSort },
    },
    { name: "live.models" },
    { name: "live.errors", params: { scope: errorScope } },
    { name: "live.routing", params: { window: routingWindow, limit: 100 } },
    { name: "live.egress" },
    { name: "live.system" },
    { name: "live.upstreams" },
    {
      name: "live.timeseries",
      params: {
        metric: "requests",
        interval: "5m",
        from: new Date(seriesFrom).toISOString(),
      },
    },
  ];

  return (
    <>
      <PageTitle title="实时" />
      <LiveProvider topics={topics}>
        <LiveBody
          view={view}
          onView={(next) => setParam("view", next, "overview")}
          kpiRange={kpiRange}
          onKpiRange={(next) => setParam("kpi_range", next, "today")}
          activityMetric={activityMetric}
          onActivityMetric={(next) => setParam("activity", next, "requests")}
          heatmapMetric={heatmapMetric}
          onHeatmapMetric={(next) => setParam("heatmap", next, "requests")}
          timelineWindow={timelineWindow}
          onTimelineWindow={(next) => setParam("timeline_window", next, "15m")}
          recordsLimit={recordsLimit}
          onRecordsLimit={setRecordsLimit}
          terminalOnly={terminalOnly}
          onTerminalOnly={(next) => setParam("terminal_only", next ? "1" : "", "")}
          filters={filters}
          onFilters={(next) => updateParams({ ...next })}
          conversationSort={conversationSort}
          onConversationSort={(next) => setParam("sort", next, "last_invocation")}
          conversationLimit={conversationLimit}
          onConversationLimit={setConversationLimit}
          errorScope={errorScope}
          onErrorScope={(next) => setParam("error_scope", next, "service")}
          routingWindow={routingWindow}
          onRoutingWindow={(next) => setParam("routing_window", next, "1h")}
        />
      </LiveProvider>
    </>
  );
}

function LiveBody({
  view,
  onView,
  kpiRange,
  onKpiRange,
  activityMetric,
  onActivityMetric,
  heatmapMetric,
  onHeatmapMetric,
  timelineWindow,
  onTimelineWindow,
  recordsLimit,
  onRecordsLimit,
  terminalOnly,
  onTerminalOnly,
  filters,
  onFilters,
  conversationSort,
  onConversationSort,
  conversationLimit,
  onConversationLimit,
  errorScope,
  onErrorScope,
  routingWindow,
  onRoutingWindow,
}: {
  view: LiveView;
  onView: (next: LiveView) => void;
  kpiRange: KpiRange;
  onKpiRange: (next: KpiRange) => void;
  activityMetric: ActivityMetric;
  onActivityMetric: (next: ActivityMetric) => void;
  heatmapMetric: HeatmapMetric;
  onHeatmapMetric: (next: HeatmapMetric) => void;
  timelineWindow: TimelineWindow;
  onTimelineWindow: (next: TimelineWindow) => void;
  recordsLimit: 20 | 50 | 100;
  onRecordsLimit: (next: 20 | 50 | 100) => void;
  terminalOnly: boolean;
  onTerminalOnly: (next: boolean) => void;
  filters: RecordsFilterState;
  onFilters: (next: RecordsFilterState) => void;
  conversationSort: ConversationSort;
  onConversationSort: (next: ConversationSort) => void;
  conversationLimit: number;
  onConversationLimit: (next: number) => void;
  errorScope: ErrorScope;
  onErrorScope: (next: ErrorScope) => void;
  routingWindow: RoutingWindow;
  onRoutingWindow: (next: RoutingWindow) => void;
}) {
  const routeTraceEnabled = useFeature("routing.route_trace")?.value !== false;
  return (
    <div className="live-page">
      <div className="live-view-tabs" role="tablist" aria-label="实时视图">
        {liveViews.map((item) => (
          <Tooltip key={item.id} content={item.summary} side="bottom">
            <button
              id={`live-tab-${item.id}`}
              type="button"
              role="tab"
              aria-selected={view === item.id}
              aria-controls={`live-view-${item.id}`}
              className="live-view-tab"
              onClick={() => onView(item.id)}
            >
              {item.label}
            </button>
          </Tooltip>
        ))}
      </div>
      <div
        id={`live-view-${view}`}
        role="tabpanel"
        aria-labelledby={`live-tab-${view}`}
        className="live-view-panel"
      >
        {view !== "operations" ? (
          <LiveStatusStrip onOpenOperations={() => onView("operations")} />
        ) : null}
        {view === "overview" ? (
          <>
            <KpiSection range={kpiRange} onRange={onKpiRange} />
            <ActivitySection
              range={kpiRange}
              metric={activityMetric}
              onMetric={onActivityMetric}
              timelineWindow={timelineWindow}
              onTimelineWindow={onTimelineWindow}
            />
            <WorkingSetSection
              preview
              onOpenFull={() => onView("conversations")}
              sort={conversationSort}
              onSort={onConversationSort}
              limit={conversationLimit}
              onLimit={onConversationLimit}
            />
            <RecordsPreview onOpenFull={() => onView("records")} />
          </>
        ) : null}
        {view === "conversations" ? (
          <WorkingSetSection
            sort={conversationSort}
            onSort={onConversationSort}
            limit={conversationLimit}
            onLimit={onConversationLimit}
          />
        ) : null}
        {view === "records" ? (
          <RecordsSection
            limit={recordsLimit}
            onLimit={onRecordsLimit}
            terminalOnly={terminalOnly}
            onTerminalOnly={onTerminalOnly}
            filters={filters}
            onFilters={onFilters}
          />
        ) : null}
        {view === "insights" ? (
          <>
            <ModelsSection />
            <ErrorsSection scope={errorScope} onScope={onErrorScope} />
            <HeatmapSection metric={heatmapMetric} onMetric={onHeatmapMetric} />
          </>
        ) : null}
        {view === "operations" ? (
          <>
            <FreshnessSection />
            <RoutingSection window={routingWindow} onWindow={onRoutingWindow} />
            <RejectionsSection window={routingWindow} enabled={routeTraceEnabled} />
            <EgressSection />
            <CoresSection />
          </>
        ) : null}
      </div>
    </div>
  );
}
