import { ChevronLeft } from "lucide-react";
import { Link, useLocation } from "react-router";
import { Tooltip } from "../../components/tooltip";
import { upstreamDetailSource, upstreamListPath, upstreamLivePath } from "../upstreams/paths";

/** The old working-set selector, kept for the legacy `/live` redirect mapping. */
export const WORK_SET_PARAM = "work_set";
export const WORK_SET_UPSTREAMS = "upstreams";

/**
 * Back affordance for the live detail pages. It hangs in the gutter left of the
 * page title, so the pages keep their actions area for real actions, and the
 * accessible name carries the destination the icon cannot show.
 */
export function BackLink({ to, label }: { to: string; label: string }) {
  return (
    <Tooltip content={label} side="bottom">
      <Link to={to} className="page-back" aria-label={label}>
        <ChevronLeft size={20} strokeWidth={2.5} aria-hidden="true" />
      </Link>
    </Tooltip>
  );
}

/** 会话详情 returns to the session page. */
export function BackToConversations() {
  const { search } = useLocation();
  const current = new URLSearchParams(search);
  const params = new URLSearchParams();
  const sort = current.get("sort");
  const sessionsSort = current.get("sessions_sort");
  if (sort) params.set("sort", sort);
  if (sessionsSort) params.set("sessions_sort", sessionsSort);
  const query = params.toString();
  const to = query ? `/live/sessions?${query}` : "/live/sessions";
  return <BackLink to={to} label="返回会话列表" />;
}

/** 上游详情 returns to the presentation or list it was opened from. */
export function BackToUpstreams() {
  const { state } = useLocation();
  const target = upstreamBackTarget(state);
  return <BackLink to={target.to} label={target.label} />;
}

/** Direct deep links have no source, so they return to the management list. */
export function upstreamBackTarget(state: unknown): { to: string; label: string } {
  if (upstreamDetailSource(state) === "live") {
    return { to: upstreamLivePath, label: "返回上游运行态" };
  }
  return { to: upstreamListPath, label: "返回上游列表" };
}
