import { ChevronLeft } from "lucide-react";
import { Link } from "react-router";

/**
 * Back affordance for the live detail pages. It hangs in the gutter left of the
 * page title, so the pages keep their actions area for real actions, and the
 * accessible name carries the destination the icon cannot show.
 */
export function BackToConversations() {
  return (
    <Link
      to="/live?view=conversations"
      className="page-back"
      aria-label="返回会话列表"
      title="返回会话列表"
    >
      <ChevronLeft size={20} strokeWidth={1.75} aria-hidden="true" />
    </Link>
  );
}
