import { createContext, type ReactNode, useCallback, useContext, useMemo, useState } from "react";
import { useSearchParams } from "react-router";
import { type RecordFilterState, readRecordFilters, writeRecordFilters } from "../records/filters";
import { type ActivityMetric, type HeatmapMetric, HOUR } from "./derive";
import type { KpiRange } from "./panels-overview";
import type { ErrorScope } from "./panels-signals";

export type TimelineWindow = "5m" | "15m" | "1h";
export type ConversationSort = "last_invocation" | "cost" | "tokens" | "created_at";
export type RoutingWindow = "15m" | "1h" | "6h" | "24h";
export type LiveView = "overview" | "conversations" | "records" | "insights" | "operations";

const timelineWindows: readonly TimelineWindow[] = ["5m", "15m", "1h"];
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

export function conversationSessionLimit(limit: number): 20 | 50 | 100 {
  return limit <= 20 ? 20 : limit <= 50 ? 50 : 100;
}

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

export interface LiveParams {
  kpiRange: KpiRange;
  setKpiRange: (next: KpiRange) => void;
  activityMetric: ActivityMetric;
  setActivityMetric: (next: ActivityMetric) => void;
  heatmapMetric: HeatmapMetric;
  setHeatmapMetric: (next: HeatmapMetric) => void;
  timelineWindow: TimelineWindow;
  setTimelineWindow: (next: TimelineWindow) => void;
  recordsLimit: 20 | 50 | 100;
  setRecordsLimit: (next: 20 | 50 | 100) => void;
  filters: RecordFilterState;
  setFilters: (next: RecordFilterState) => void;
  conversationSort: ConversationSort;
  setConversationSort: (next: ConversationSort) => void;
  conversationLimit: number;
  setConversationLimit: (next: number) => void;
  persistentSort: ConversationSort;
  setPersistentSort: (next: ConversationSort) => void;
  persistentLimit: number;
  setPersistentLimit: (next: number) => void;
  errorScope: ErrorScope;
  setErrorScope: (next: ErrorScope) => void;
  routingWindow: RoutingWindow;
  setRoutingWindow: (next: RoutingWindow) => void;
  seriesFrom: number;
}

const LiveParamsContext = createContext<LiveParams | null>(null);

/**
 * The live workspace owns the URL-backed controls for every live-backed page.
 * Keeping them in one provider means the shared SSE topic list and the visible
 * panels always read the same values, and switching pages does not reset them.
 */
export function LiveParamsProvider({ children }: { children: ReactNode }) {
  const [searchParams, setSearchParams] = useSearchParams();
  const [recordsLimit, setRecordsLimit] = useState<20 | 50 | 100>(50);
  const [conversationLimit, setConversationLimit] = useState(20);
  const [persistentLimit, setPersistentLimit] = useState(20);
  // The server defaults `to` to now, so a long-lived page keeps receiving new
  // buckets instead of freezing on the mount time.
  const [seriesFrom] = useState(() => Date.now() - 7 * 24 * HOUR);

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
  const setParam = useCallback(
    (key: string, value: string, fallback: string) =>
      updateParams({ [key]: value === fallback ? null : value }),
    [updateParams],
  );

  const value = useMemo<LiveParams>(() => {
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
    const persistentSort = readLiveParam(
      searchParams,
      "sessions_sort",
      conversationSorts,
      "last_invocation",
    );
    const timelineWindow = readLiveParam(searchParams, "timeline_window", timelineWindows, "15m");
    const filters = readRecordFilters(searchParams);
    return {
      kpiRange,
      setKpiRange: (next) => setParam("kpi_range", next, "today"),
      activityMetric,
      setActivityMetric: (next) => setParam("activity", next, "requests"),
      heatmapMetric,
      setHeatmapMetric: (next) => setParam("heatmap", next, "requests"),
      timelineWindow,
      setTimelineWindow: (next) => setParam("timeline_window", next, "15m"),
      recordsLimit,
      setRecordsLimit,
      filters,
      setFilters: (next) =>
        setSearchParams((current) => writeRecordFilters(current, next), { replace: true }),
      conversationSort,
      setConversationSort: (next) => setParam("sort", next, "last_invocation"),
      conversationLimit,
      setConversationLimit,
      persistentSort,
      setPersistentSort: (next) => setParam("sessions_sort", next, "last_invocation"),
      persistentLimit,
      setPersistentLimit,
      errorScope,
      setErrorScope: (next) => setParam("error_scope", next, "service"),
      routingWindow,
      setRoutingWindow: (next) => setParam("routing_window", next, "1h"),
      seriesFrom,
    };
  }, [
    searchParams,
    setParam,
    setSearchParams,
    recordsLimit,
    conversationLimit,
    persistentLimit,
    seriesFrom,
  ]);

  return <LiveParamsContext.Provider value={value}>{children}</LiveParamsContext.Provider>;
}

export function useLiveParams(): LiveParams {
  const value = useContext(LiveParamsContext);
  if (!value) throw new Error("LiveParamsProvider is missing above the live workspace");
  return value;
}
