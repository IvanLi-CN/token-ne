import { Navigate, useLocation } from "react-router";
import { LiveWorkspace } from "../features/live/workspace";

/**
 * The live-backed pages share one layout so the SSE channel and the in-flight
 * snapshot survive navigation. The legacy `/live` single page is redirected to
 * the page that now owns its view.
 */
export function LiveRoutes() {
  const { pathname, search, hash } = useLocation();
  if (pathname === "/live" || pathname === "/live/") {
    const params = new URLSearchParams(search);
    const view = params.get("view");
    const workSet = params.get("work_set");
    params.delete("view");
    params.delete("work_set");

    let target = "/";
    if (workSet === "upstreams") {
      target = "/upstreams";
      params.set("presentation", "live");
    } else if (view === "conversations") {
      target = "/live/sessions";
    } else if (view === "records") {
      target = "/live/records";
      params.set("mode", "live");
    } else if (view === "insights") {
      target = "/live/analytics";
      params.set("scope", "live");
    } else if (view === "operations") {
      target = "/live/operations";
    } else {
      params.set("scope", "live");
    }

    const nextSearch = params.toString();
    return (
      <Navigate
        to={{ pathname: target, search: nextSearch ? `?${nextSearch}` : "", hash }}
        replace
      />
    );
  }
  return <LiveWorkspace />;
}
