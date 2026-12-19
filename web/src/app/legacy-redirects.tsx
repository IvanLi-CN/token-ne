import type { ReactElement } from "react";
import { Navigate, useLocation, useParams } from "react-router";
import { isUpstreamDetailTab, upstreamDetailPath } from "../features/upstreams/paths";

/**
 * Redirect a legacy route to its canonical page without dropping the query
 * string. `?request=` deep links and historical range/filter parameters must
 * survive the move (REQ-NAV-010).
 */
function redirectWith(
  search: string,
  hash: string,
  pathname: string,
  changes: Record<string, string>,
): ReactElement {
  const params = new URLSearchParams(search);
  for (const [key, value] of Object.entries(changes)) params.set(key, value);
  const nextSearch = params.toString();
  return <Navigate to={{ pathname, search: nextSearch ? `?${nextSearch}` : "", hash }} replace />;
}

export function RequestsRedirect(): ReactElement {
  const { search, hash } = useLocation();
  return redirectWith(search, hash, "/live/records", { mode: "history" });
}

export function StatsRedirect(): ReactElement {
  const { search, hash } = useLocation();
  return redirectWith(search, hash, "/live/analytics", { scope: "history" });
}

/** `/live/upstreams/:id?section=` → `/upstreams/:id/:tab` (route keeps `?scope=`). */
export function LegacyUpstreamDetailRedirect(): ReactElement {
  const { upstream_id: upstreamId } = useParams<{ upstream_id: string }>();
  const { search, hash, state } = useLocation();
  const params = new URLSearchParams(search);
  const legacySection = params.get("section");
  params.delete("section");
  const tab = isUpstreamDetailTab(legacySection) ? legacySection : "conversations";
  const nextSearch = params.toString();
  return (
    <Navigate
      to={{
        pathname: upstreamDetailPath(upstreamId ?? "", tab),
        search: nextSearch ? `?${nextSearch}` : "",
        hash,
      }}
      state={state}
      replace
    />
  );
}

/** The retired standalone edit route now lives in the settings tab. */
export function UpstreamEditRedirect(): ReactElement {
  const { upstream_id: upstreamId } = useParams<{ upstream_id: string }>();
  const { search, hash, state } = useLocation();
  return (
    <Navigate
      to={{ pathname: upstreamDetailPath(upstreamId ?? "", "settings"), search, hash }}
      state={state}
      replace
    />
  );
}
