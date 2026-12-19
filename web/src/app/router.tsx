import {
  createBrowserRouter,
  Link,
  type LoaderFunctionArgs,
  Navigate,
  type RouteObject,
  redirect,
  useRevalidator,
  useRouteError,
} from "react-router";
import { ErrorState, PageHeader, Spinner } from "../components/primitives";
import UpstreamsList from "../features/upstreams/page";
import { ApiError, authApi, onUnauthorized } from "../lib/api";
import { loginPath } from "../lib/guards";
import { queryClient } from "../lib/query-client";
import CoresPage from "../pages/cores";
import CoreDeploymentsPage from "../pages/cores/deployments";
import FeaturesPage from "../pages/features";
import AnalyticsPage from "../pages/live/analytics";
import LiveConversationPage from "../pages/live/conversation";
import OperationsPage from "../pages/live/operations";
import RecordsPage from "../pages/live/records";
import SessionsPage from "../pages/live/sessions";
import LoginPage from "../pages/login";
import OverviewPage from "../pages/overview";
import SettingsPage from "../pages/settings";
import AccessKeysPage from "../pages/system/access-keys";
import SystemProxyPage from "../pages/system/proxy";
import SystemProxyEgressPage from "../pages/system/proxy/egress";
import SystemProxyImportPage from "../pages/system/proxy/import";
import SystemProxySubscriptionPage from "../pages/system/proxy/subscription";
import SystemTasksPage from "../pages/system/tasks";
import RecalcTaskPage from "../pages/system/tasks/recalc";
import SystemModelsPage from "../pages/system-models";
import SystemModelEditPage from "../pages/system-models/edit";
import UpstreamPage from "../pages/upstreams";
import UpstreamDetailPage from "../pages/upstreams/detail";
import UpstreamEditRedirect from "../pages/upstreams/edit-redirect";
import UpstreamHubHandoffPage from "../pages/upstreams/hub-handoff";
import UpstreamsTrashPage from "../pages/upstreams/trash";
import { HubHandoffLayout } from "./hub-handoff-layout";
import { LegacyUpstreamDetailRedirect, RequestsRedirect, StatsRedirect } from "./legacy-redirects";
import { LiveRoutes } from "./live-routes";
import { AppShell } from "./shell";
import { SystemLayout } from "./system-layout";

export async function sessionLoader({ request }: LoaderFunctionArgs) {
  try {
    return await authApi.me(request.signal);
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      queryClient.clear();
      const url = new URL(request.url);
      throw redirect(loginPath(`${url.pathname}${url.search}`));
    }
    throw error;
  }
}

function RouteError() {
  const error = useRouteError();
  const revalidator = useRevalidator();
  return (
    <main className="main-content">
      <PageHeader title="暂时无法打开页面" />
      <ErrorState
        message={error instanceof ApiError ? error.message : "页面加载失败，请重试。"}
        onRetry={() => void revalidator.revalidate()}
      />
      <Link to="/login">返回登录</Link>
    </main>
  );
}

function NotFound() {
  return (
    <>
      <PageHeader title="页面未找到" description="请从主导航选择页面。" />
      <Link to="/">返回总览</Link>
    </>
  );
}

export const routes: RouteObject[] = [
  { path: "/login", Component: LoginPage, ErrorBoundary: RouteError },
  // HUB Companion opens these in its own window. They sit outside `AppShell` so
  // the window holds the form and nothing else, and the window can close itself
  // once the save is confirmed.
  {
    Component: HubHandoffLayout,
    loader: sessionLoader,
    ErrorBoundary: RouteError,
    HydrateFallback: () => (
      <main id="main-content" tabIndex={-1} className="hub-handoff-main">
        <Spinner label="正在验证会话" />
      </main>
    ),
    children: [
      { path: "/upstreams/hub-handoff/new", Component: UpstreamHubHandoffPage },
      {
        path: "/upstreams/hub-handoff/:upstream_id/edit",
        Component: UpstreamHubHandoffPage,
      },
    ],
  },
  {
    id: "app",
    path: "/",
    Component: AppShell,
    loader: sessionLoader,
    ErrorBoundary: RouteError,
    HydrateFallback: () => (
      <main className="main-content">
        <h1 className="visually-hidden">控制面</h1>
        <Spinner label="正在验证会话" />
      </main>
    ),
    children: [
      {
        Component: LiveRoutes,
        children: [
          { index: true, Component: OverviewPage },
          { path: "live", element: null },
          { path: "live/sessions", Component: SessionsPage },
          { path: "live/records", Component: RecordsPage },
          { path: "live/analytics", Component: AnalyticsPage },
          { path: "live/operations", Component: OperationsPage },
          {
            path: "live/conversations/:downstream_key_id/:prompt_cache_key",
            Component: LiveConversationPage,
          },
          {
            path: "live/upstreams/:upstream_id",
            Component: LegacyUpstreamDetailRedirect,
          },
          { path: "upstreams", Component: UpstreamPage },
          { path: "upstreams/:upstream_id/edit", Component: UpstreamEditRedirect },
          { path: "upstreams/:upstream_id", Component: UpstreamDetailPage },
          { path: "upstreams/:upstream_id/:tab", Component: UpstreamDetailPage },
        ],
      },
      { path: "stats", Component: StatsRedirect },
      { path: "requests", Component: RequestsRedirect },
      { path: "models", element: <Navigate to="/system/models" replace /> },
      { path: "upstreams/trash", Component: UpstreamsTrashPage },
      { path: "upstreams/new", Component: UpstreamsList },
      { path: "prices", element: <Navigate to="/system/models#prices" replace /> },
      { path: "price-sync", element: <Navigate to="/system/models#prices" replace /> },
      { path: "keys", element: <Navigate to="/system/access-keys#downstream-keys" replace /> },
      { path: "system/prices", element: <Navigate to="/system/models#prices" replace /> },
      {
        path: "system",
        Component: SystemLayout,
        children: [
          { index: true, Component: () => <Navigate to="cores" replace /> },
          { path: "cores", Component: CoresPage },
          { path: "cores/deployments", Component: CoreDeploymentsPage },
          { path: "access-keys", Component: AccessKeysPage },
          {
            path: "api-keys",
            element: <Navigate to="/system/access-keys#system-api-keys" replace />,
          },
          {
            path: "downstream-keys",
            element: <Navigate to="/system/access-keys#downstream-keys" replace />,
          },
          { path: "proxy", Component: SystemProxyPage },
          { path: "proxy/subscriptions/new", Component: SystemProxySubscriptionPage },
          {
            path: "proxy/subscriptions/:subscription_id/edit",
            Component: SystemProxySubscriptionPage,
          },
          { path: "proxy/egress/new", Component: SystemProxyEgressPage },
          { path: "proxy/egress/:proxy_id/edit", Component: SystemProxyEgressPage },
          { path: "proxy/import", Component: SystemProxyImportPage },
          { path: "tasks", Component: SystemTasksPage },
          { path: "tasks/recalc/:batch_id", Component: RecalcTaskPage },
          { path: "features", Component: FeaturesPage },
          { path: "models", Component: SystemModelsPage },
          { path: "models/:model_id/edit", Component: SystemModelEditPage },
          { path: "settings", Component: SettingsPage },
        ],
      },
      { path: "*", Component: NotFound },
    ],
  },
];

export function createAppRouter() {
  const router = createBrowserRouter(routes);
  onUnauthorized(() => {
    queryClient.clear();
    const { pathname, search, hash } = router.state.location;
    if (pathname !== "/login")
      void router.navigate(loginPath(`${pathname}${search}${hash}`), { replace: true });
  });
  return router;
}
