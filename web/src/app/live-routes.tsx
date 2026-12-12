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
    const target =
      params.get("view") === "records" || params.get("work_set") === "upstreams"
        ? "/live/records"
        : "/live/sessions";
    return <Navigate to={{ pathname: target, search, hash }} replace />;
  }
  return <LiveWorkspace />;
}
