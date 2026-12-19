import { matchPath } from "react-router";
import { deployedRoutePaths } from "./route-paths";

export interface MainSection {
  to: string;
  label: string;
}

export interface SystemChild {
  /** The page path, or that path plus a `#section` anchor inside it. */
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
 * The live workspace's former tabs are the top-level pages now; 上游 addresses
 * its live presentation, while the historical entries keep their own names.
 */
export const mainSections: readonly MainSection[] = [
  { to: "/", label: "总览" },
  { to: "/live/sessions", label: "会话" },
  { to: "/upstreams?presentation=live", label: "上游" },
  { to: "/live/records", label: "记录" },
  { to: "/live/analytics", label: "分析" },
  { to: "/live/operations", label: "运行态" },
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
  {
    to: "/system/access-keys",
    label: "访问密钥",
    children: [
      { href: "/system/access-keys#system-api-keys", label: "系统 API Key" },
      { href: "/system/access-keys#downstream-keys", label: "下游密钥" },
    ],
  },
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
  "/live": "会话",
  "/live/sessions": "会话",
  "/live/records": "记录",
  "/live/analytics": "分析",
  "/live/operations": "运行态",
  "/stats": "分析",
  "/requests": "记录",
  "/upstreams": "上游",
  "/upstreams/trash": "上游回收站",
  "/keys": "下游密钥",
  "/system": "系统",
  "/system/models": "模型",
  "/system/cores": "Cores",
  "/system/cores/deployments": "部署记录",
  "/system/access-keys": "访问密钥",
  "/system/api-keys": "访问密钥",
  "/system/downstream-keys": "访问密钥",
  "/system/proxy": "代理",
  "/system/tasks": "计划任务",
  "/system/features": "功能",
  "/system/settings": "设置",
};

export function pageTitleFor(pathname: string): string {
  const normalized = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  const exact = pageTitles[normalized];
  if (exact) return exact;
  // A known subroute still belongs to its section: /upstreams/new and the detail
  // route must name 上游. Unknown paths stay "页面未找到" so the title never
  // claims a page the router renders as not found.
  const known = deployedRoutePaths.some((path) => matchPath(path, normalized));
  if (!known) return "页面未找到";
  const systemParent = systemSections.find(
    (section) => section.to !== undefined && normalized.startsWith(`${section.to}/`),
  );
  if (systemParent) return systemParent.label;
  return mainSectionForPath(normalized)?.label ?? "页面未找到";
}

/**
 * The top-level section that owns a path, including detail routes whose URL
 * does not share the section prefix (会话详情, 上游运行态详情).
 */
export function mainSectionForPath(pathname: string): MainSection | undefined {
  const normalized = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  const known = deployedRoutePaths.some((path) => matchPath(path, normalized));
  if (!known) return undefined;
  if (normalized === "/") return mainSections[0];
  if (normalized.startsWith("/live/conversations/")) {
    return mainSections.find((section) => section.to === "/live/sessions");
  }
  if (normalized.startsWith("/live/upstreams/") || normalized.startsWith("/upstreams/")) {
    return mainSections.find((section) => section.to.startsWith("/upstreams"));
  }
  return mainSections.find((section) => {
    const path = section.to.split("?")[0];
    return path !== "/" && (normalized === path || normalized.startsWith(`${path}/`));
  });
}

export interface NavigationDestination {
  path: string;
  label: string;
}

/**
 * 系统子导航的 active 规则：锚点同时接受正常 hash 匹配和订阅编辑路由前缀,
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

/**
 * The nav path for an exact location. Query-bearing destinations (上游) compare
 * by pathname, so the shell and the command panel agree while a presentation
 * query is present.
 */
export function destinationPathMatches(destination: string, location: string): boolean {
  return destination.split("?")[0] === location.split("?")[0];
}

/** Flat page list used by the command panel and the adaptive pin/recent state. */
export const navigationDestinations: readonly NavigationDestination[] = [
  ...mainSections.map(({ to, label }) => ({ path: to, label })),
  { path: "/upstreams?presentation=list", label: "上游 / 列表" },
  { path: "/upstreams?presentation=model", label: "上游 / 模型" },
  ...systemSections.flatMap((section) => [
    { path: section.to, label: `系统 / ${section.label}` },
    ...section.children
      .filter((child) => !child.href.includes("#"))
      .map((child) => ({ path: child.href, label: child.label })),
  ]),
];
