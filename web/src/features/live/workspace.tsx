import { Outlet } from "react-router";
import { LiveProvider } from "./context";
import type { LiveTopicSpec } from "./contract";
import { type LiveParams, LiveParamsProvider, useLiveParams } from "./params";

function topicsFor(params: LiveParams): LiveTopicSpec[] {
  return [
    { name: "live.summary", params: { range: params.kpiRange } },
    { name: "live.active" },
    {
      name: "live.records",
      params: { limit: params.recordsLimit, filters: { ...params.filters } },
    },
    {
      name: "live.conversations",
      params: { limit: params.conversationLimit, sort: params.conversationSort },
    },
    { name: "live.models" },
    { name: "live.errors", params: { scope: params.errorScope } },
    { name: "live.routing", params: { window: params.routingWindow, limit: 100 } },
    { name: "live.egress" },
    { name: "live.system" },
    { name: "live.upstreams" },
    {
      name: "live.timeseries",
      params: {
        metric: "requests",
        interval: "5m",
        from: new Date(params.seriesFrom).toISOString(),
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

/** Pathless layout for the live-backed routes that do not start with `/live`. */
export function LiveSurfaceWorkspace() {
  return (
    <LiveParamsProvider>
      <LiveProviderOutlet />
    </LiveParamsProvider>
  );
}

function LiveProviderOutlet() {
  const params = useLiveParams();
  return (
    <LiveProvider topics={topicsFor(params)}>
      <Outlet />
    </LiveProvider>
  );
}
