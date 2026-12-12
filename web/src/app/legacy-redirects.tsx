import type { ReactElement } from "react";
import { Navigate, useLocation } from "react-router";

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
