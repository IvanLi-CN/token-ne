import { useNavigate } from "react-router";
import { PageTitle } from "../../components/primitives";
import { useFeature } from "../features/feature-switch";
import { FreshnessSection } from "./panels-freshness";
import { ActivitySection, HeatmapSection, KpiSection, LiveStatusStrip } from "./panels-overview";
import {
  ModelsSection,
  PersistentSessionsSection,
  RecordsPreview,
  RecordsSection,
  WorkingSetSection,
} from "./panels-performance";
import {
  CoresSection,
  EgressSection,
  ErrorsSection,
  RejectionsSection,
  RoutingSection,
} from "./panels-signals";
import { type LiveView as LiveViewName, useLiveParams } from "./params";

/**
 * One live-backed view inside the shared LiveWorkspace. The workspace owns the
 * single SSE channel and the URL-backed controls; this component only chooses
 * which panels the current top-level page renders.
 */
export function LiveView({ view }: { view: LiveViewName }) {
  const params = useLiveParams();
  const navigate = useNavigate();
  const routeTraceEnabled = useFeature("routing.route_trace")?.value !== false;
  return (
    <div className="live-view-panel">
      {view !== "operations" ? (
        <LiveStatusStrip onOpenOperations={() => navigate("/live/operations")} />
      ) : null}
      {view === "overview" ? (
        <>
          <KpiSection range={params.kpiRange} onRange={params.setKpiRange} />
          <ActivitySection
            range={params.kpiRange}
            metric={params.activityMetric}
            onMetric={params.setActivityMetric}
            timelineWindow={params.timelineWindow}
            onTimelineWindow={params.setTimelineWindow}
          />
          <WorkingSetSection
            preview
            onOpenFull={() => navigate("/live/sessions")}
            sort={params.conversationSort}
            onSort={params.setConversationSort}
            limit={params.conversationLimit}
            onLimit={params.setConversationLimit}
          />
          <RecordsPreview onOpenFull={() => navigate("/live/records")} />
        </>
      ) : null}
      {view === "conversations" ? (
        <>
          <PersistentSessionsSection
            sort={params.conversationSort}
            onSort={params.setConversationSort}
            limit={params.conversationLimit}
            onLimit={params.setConversationLimit}
          />
          <WorkingSetSection
            sort={params.conversationSort}
            onSort={params.setConversationSort}
            limit={params.conversationLimit}
            onLimit={params.setConversationLimit}
          />
        </>
      ) : null}
      {view === "records" ? (
        <RecordsSection
          limit={params.recordsLimit}
          onLimit={params.setRecordsLimit}
          filters={params.filters}
          onFilters={params.setFilters}
        />
      ) : null}
      {view === "insights" ? (
        <>
          <ModelsSection />
          <ErrorsSection scope={params.errorScope} onScope={params.setErrorScope} />
          <HeatmapSection metric={params.heatmapMetric} onMetric={params.setHeatmapMetric} />
        </>
      ) : null}
      {view === "operations" ? (
        <>
          <FreshnessSection />
          <RoutingSection window={params.routingWindow} onWindow={params.setRoutingWindow} />
          <RejectionsSection window={params.routingWindow} enabled={routeTraceEnabled} />
          <EgressSection />
          <CoresSection />
        </>
      ) : null}
    </div>
  );
}

export function LiveViewPage({ view, title }: { view: LiveViewName; title: string }) {
  return (
    <>
      <PageTitle title={title} />
      <div className="live-page">
        <LiveView view={view} />
      </div>
    </>
  );
}
