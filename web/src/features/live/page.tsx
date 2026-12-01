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
} from "./panels-overview";
import {
  emptyRecordFilters,
  ModelsSection,
  type RecordsFilterState,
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
/**
 * `/live` (FR-28). The page owns every topic parameter so a control change is
 * one `setTopics` call: the engine reopens the single SSE channel and all
 * regions receive a fresh snapshot. Chart-only switches stay local.
 */
export default function LivePage() {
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
      <FreshnessSection />
      <KpiSection range={kpiRange} onRange={onKpiRange} />
      <ActivitySection
        range={kpiRange}
        metric={activityMetric}
        onMetric={onActivityMetric}
        timelineWindow={timelineWindow}
        onTimelineWindow={onTimelineWindow}
      />
      <HeatmapSection metric={heatmapMetric} onMetric={onHeatmapMetric} />
      <ModelsSection />
      <WorkingSetSection
        sort={conversationSort}
        onSort={onConversationSort}
        limit={conversationLimit}
        onLimit={onConversationLimit}
        onFilterUpstream={onFilterUpstream}
      />
      <RecordsSection
        limit={recordsLimit}
        onLimit={onRecordsLimit}
        filters={filters}
        onFilters={onFilters}
      />
      <ErrorsSection scope={errorScope} onScope={onErrorScope} />
      <RoutingSection window={routingWindow} onWindow={onRoutingWindow} />
      <EgressSection />
      <CoresSection />
    </div>
  );
}
