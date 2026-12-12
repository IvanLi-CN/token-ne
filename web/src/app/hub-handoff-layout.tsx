import { Outlet } from "react-router";

/**
 * The layout for the pages HUB Companion opens in its own window.
 *
 * It sits outside `AppShell` on purpose: that window is the upstream form, not a
 * place to browse the console, so the site's navigation bar is absent. What it
 * still provides is the frame every page needs — the main landmark, the
 * page-title focus target and a readable measure for a long form.
 */
export function HubHandoffLayout() {
  return (
    <main id="main-content" tabIndex={-1} className="hub-handoff-main">
      <Outlet />
    </main>
  );
}
