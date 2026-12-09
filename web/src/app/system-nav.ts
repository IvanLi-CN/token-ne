import { matchPath } from "react-router";
import { deployedRoutePaths } from "./route-paths";

export interface MainSection {
  to: string;
  label: string;
}

export interface SystemChild {
  href: string;
  label: string;
}

export interface SystemSection {
  to: string;
  label: string;
  children: readonly SystemChild[];
}

/**
 * Navigation truth for the shell, the command panel and the document title.
 * Models and Prices live at the top level; the system tree owns Cores, the
 * feature center, and settings, so a page never has two names or two active
 * destinations.
 */
export const mainSections: readonly MainSection[] = [
  { to: "/", label: "总览" },
  { to: "/live", label: "实时" },
  { to: "/stats", label: "统计" },
  { to: "/requests", label: "请求" },
  { to: "/upstreams", label: "Upstreams" },
  { to: "/keys", label: "Downstream Keys" },
  { to: "/system", label: "系统" },
];

export const systemSections: readonly SystemSection[] = [
  {
    to: "/system/cores",
    label: "Cores",
    children: [
      { href: "/system/cores#core-deployments", label: "部署进度" },
      { href: "/system/cores#core-inventory", label: "核心实例与版本" },
      { href: "/system/cores#data-plane-settings", label: "数据面设置" },
      { href: "/system/cores#affinity-preferences", label: "亲和偏好" },
    ],
  },
  {
    to: "/system/proxy",
    label: "代理",
    children: [
      { href: "/system/proxy#subscriptions", label: "订阅" },
      { href: "/system/proxy#profiles", label: "添加的代理" },
      { href: "/system/proxy#inventory", label: "全部代理" },
    ],
  },
  { to: "/system/tasks", label: "计划任务", children: [] },
  { to: "/system/features", label: "功能", children: [] },
  { to: "/system/api-keys", label: "系统 API Key", children: [] },
  {
    to: "/system/models",
    label: "模型",
    children: [
      { href: "/system/models#models", label: "清单" },
      { href: "/system/models#routes", label: "路由" },
      { href: "/system/models#prices", label: "价格" },
    ],
  },
  { to: "/system/settings", label: "设置", children: [] },
];

const pageTitles: Record<string, string> = {
  "/": "总览",
  "/live": "实时",
  "/stats": "统计",
  "/requests": "请求",
  "/upstreams": "Upstreams",
  "/upstreams/trash": "上游回收站",
  "/keys": "Downstream Keys",
  "/system": "系统",
  "/system/models": "模型",
  "/system/cores": "Cores",
  "/system/cores/deployments": "部署记录",
  "/system/api-keys": "系统 API Key",
  "/system/proxy": "代理",
  "/system/tasks": "计划任务",
  "/system/features": "功能",
  "/system/settings": "设置",
};

export function pageTitleFor(pathname: string): string {
  const normalized = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  const exact = pageTitles[normalized];
  if (exact) return exact;
  // A known subroute still belongs to its section: /upstreams/new and the edit
  // route must name Upstreams. Unknown paths stay "页面未找到" so the title never
  // claims a page the router renders as not found.
  const known = deployedRoutePaths.some((path) => matchPath(path, normalized));
  if (!known) return "页面未找到";
  const systemParent = systemSections.find(
    (section) => section.to !== "/system" && normalized.startsWith(`${section.to}/`),
  );
  if (systemParent) return systemParent.label;
  const parent = mainSections.find(
    (section) => section.to !== "/" && normalized.startsWith(`${section.to}/`),
  );
  return parent?.label ?? "页面未找到";
}

export interface NavigationDestination {
  path: string;
  label: string;
}

/**
 * 系统子导航的 active 规则：锚点同时接受正常 hash 匹配和订阅编辑路由前缀，
 * 桌面树与移动树共用同一事实来源。
 */
export function systemChildActive(href: string, rawPathname: string, hash: string): boolean {
  const pathname = rawPathname.length > 1 ? rawPathname.replace(/\/+$/, "") : rawPathname;
  const [path, target = ""] = href.split("#");
  const hashMatch = pathname === path && (target ? hash === `#${target}` : hash === "");
  if (path === "/system/proxy" && target === "subscriptions") {
    return pathname.startsWith("/system/proxy/subscriptions/") || hashMatch;
  }
  if (path === "/system/proxy" && target === "profiles") {
    return (
      pathname.startsWith("/system/proxy/egress/") ||
      pathname === "/system/proxy/import" ||
      hashMatch
    );
  }
  return hashMatch;
}

/** Flat page list used by the command panel and the adaptive pin/recent state. */
export const navigationDestinations: readonly NavigationDestination[] = [
  ...mainSections.map(({ to, label }) => ({ path: to, label })),
  ...systemSections.flatMap((section) => [
    { path: section.to, label: `系统 / ${section.label}` },
    ...section.children
      .filter((child) => !child.href.includes("#"))
      .map((child) => ({ path: child.href, label: child.label })),
  ]),
];
