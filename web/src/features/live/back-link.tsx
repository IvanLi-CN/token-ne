import { ChevronLeft } from "lucide-react";
import { Link } from "react-router";
import { Tooltip } from "../../components/tooltip";

/**
 * The working-set 上游 grid lives inside the `conversations` live view; the view
 * itself is URL-addressed, and this key selects the grid the 上游 card came from
 * (REQ-LIVE-029).
 */
export const WORK_SET_PARAM = "work_set";
export const WORK_SET_UPSTREAMS = "upstreams";
/** `/live` on the 上游 grid of the working set. */
export const upstreamWorkSetPath = `/live?view=conversations&${WORK_SET_PARAM}=${WORK_SET_UPSTREAMS}`;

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

/** 会话详情 returns to the conversation grid of the working set. */
export function BackToConversations() {
  return <BackLink to="/live?view=conversations" label="返回会话列表" />;
}

/** 上游详情 returns to the 上游 grid of the working set it was opened from. */
export function BackToUpstreams() {
  return <BackLink to={upstreamWorkSetPath} label="返回上游列表" />;
}
