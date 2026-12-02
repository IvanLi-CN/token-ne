import { useState } from "react";
import { PageTitle } from "../../components/primitives";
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
  emptyRecordFilters,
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
  RoutingSection,
} from "./panels-signals";

type TimelineWindow = "5m" | "15m" | "1h";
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

function normalizeLiveView(value: string | null): LiveView {
  return value === "conversations" ||
    value === "records" ||
    value === "insights" ||
    value === "operations"
    ? value
    : "overview";
}
/**
 * `/live` (FR-28). The page owns every topic parameter so a control change is
 * one `setTopics` call: the engine reopens the single SSE channel and all
 * regions receive a fresh snapshot. Chart-only switches stay local.
 */
export default function LivePage() {
  // The demo runtime mirrors foreign query keys into the address bar without
  // notifying the router, so the live view reads and writes the URL directly.
  const [view, setViewState] = useState<LiveView>(() =>
    normalizeLiveView(new URLSearchParams(window.location.search).get("view")),
  );
  const setView = (next: LiveView) => {
    setViewState(next);
    const params = new URLSearchParams(window.location.search);
    if (next === "overview") params.delete("view");
    else params.set("view", next);
    const search = params.toString();
    window.history.replaceState(
      window.history.state,
      "",
      `${window.location.pathname}${search ? `?${search}` : ""}${window.location.hash}`,
    );
  };
  const [kpiRange, setKpiRange] = useState<KpiRange>("today");
  const [activityMetric, setActivityMetric] = useState<ActivityMetric>("requests");
  const [heatmapMetric, setHeatmapMetric] = useState<HeatmapMetric>("requests");
  const [timelineWindow, setTimelineWindow] = useState<TimelineWindow>("15m");
  const [recordsLimit, setRecordsLimit] = useState<20 | 50 | 100>(50);
  const [filters, setFilters] = useState<RecordsFilterState>(emptyRecordFilters);
  const [conversationSort, setConversationSort] = useState<ConversationSort>("last_invocation");
  const [conversationLimit, setConversationLimit] = useState(20);
  const [errorScope, setErrorScope] = useState<ErrorScope>("service");
  const [routingWindow, setRoutingWindow] = useState<RoutingWindow>("1h");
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

  const filterUpstream = (upstreamId: string) => {
    setFilters({ ...emptyRecordFilters, upstream: upstreamId });
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    window.setTimeout(() => {
      document
        .getElementById("live-records")
        ?.scrollIntoView({ behavior: reduce ? "auto" : "smooth" });
    }, 0);
  };

  return (
    <>
      <PageTitle title="实时" />
      <LiveProvider topics={topics}>
        <LiveBody
          view={view}
          onView={setView}
          kpiRange={kpiRange}
          onKpiRange={setKpiRange}
          activityMetric={activityMetric}
          onActivityMetric={setActivityMetric}
          heatmapMetric={heatmapMetric}
          onHeatmapMetric={setHeatmapMetric}
          timelineWindow={timelineWindow}
          onTimelineWindow={setTimelineWindow}
          recordsLimit={recordsLimit}
          onRecordsLimit={setRecordsLimit}
          filters={filters}
          onFilters={setFilters}
          conversationSort={conversationSort}
          onConversationSort={setConversationSort}
          conversationLimit={conversationLimit}
          onConversationLimit={setConversationLimit}
          errorScope={errorScope}
          onErrorScope={setErrorScope}
          routingWindow={routingWindow}
          onRoutingWindow={setRoutingWindow}
          onFilterUpstream={filterUpstream}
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
  onFilterUpstream,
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
  onFilterUpstream: (upstreamId: string) => void;
}) {
  return (
    <div className="live-page">
      <div className="live-view-tabs" role="tablist" aria-label="实时视图">
        {liveViews.map((item) => (
          <button
            key={item.id}
            id={`live-tab-${item.id}`}
            type="button"
            role="tab"
            aria-selected={view === item.id}
            aria-controls={`live-view-${item.id}`}
            className="live-view-tab"
            onClick={() => onView(item.id)}
            title={item.summary}
          >
            {item.label}
          </button>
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
              onFilterUpstream={onFilterUpstream}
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
            onFilterUpstream={onFilterUpstream}
          />
        ) : null}
        {view === "records" ? (
          <RecordsSection
            limit={recordsLimit}
            onLimit={onRecordsLimit}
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
            <EgressSection />
            <CoresSection />
          </>
        ) : null}
      </div>
    </div>
  );
}
