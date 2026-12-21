import { Outlet } from "react-router";
import { liveRecordTopicFilters } from "../records/filters";
import { LiveProvider } from "./context";
import type { LiveTopicSpec } from "./contract";
import {
  conversationSessionLimit,
  type LiveParams,
  LiveParamsProvider,
  useLiveParams,
} from "./params";

function topicsFor(params: LiveParams): LiveTopicSpec[] {
  return [
    { name: "live.summary", params: { window: params.window } },
    { name: "live.active" },
    {
      name: "live.records",
      params: { limit: params.recordsLimit, filters: liveRecordTopicFilters(params.filters) },
    },
    {
      name: "live.conversations",
      params: {
        limit: params.conversationLimit,
        sort: params.conversationSort,
        window: params.window,
      },
    },
    {
      name: "live.sessions",
      params: {
        limit: conversationSessionLimit(params.persistentLimit),
        sort: params.persistentSort === "last_invocation" ? "last_activity" : params.persistentSort,
      },
    },
    { name: "live.models" },
    { name: "live.errors", params: { scope: params.errorScope } },
    { name: "live.routing", params: { window: params.window, limit: 100 } },
    { name: "live.egress" },
    { name: "live.system" },
    { name: "live.upstreams", params: { window: params.upstreamWindow } },
    {
      name: "live.timeseries",
      params: { metric: "requests", window: params.window },
    },
    {
      name: "live.heatmap",
      params: {
        metric: "requests",
        interval: "5m",
        from: new Date(params.heatmapFrom).toISOString(),
      },
    },
  ];
}

function LiveWorkspaceBody() {
  const params = useLiveParams();
  return (
    <LiveProvider topics={topicsFor(params)}>
      <Outlet />
    </LiveProvider>
  );
}

/**
 * The single live-backed layout. It stays mounted while the user moves between
 * the live top-level pages, so the one SSE channel and the in-flight snapshot
 * survive navigation.
 */
export function LiveWorkspace() {
  return (
    <LiveParamsProvider>
      <LiveWorkspaceBody />
    </LiveParamsProvider>
  );
}
