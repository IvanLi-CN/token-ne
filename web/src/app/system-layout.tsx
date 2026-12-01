import { Link, NavLink, Outlet, useLocation } from "react-router";
import { systemSections } from "./system-nav";

export function SystemLayout() {
  const { pathname, hash } = useLocation();
  const childActive = (href: string) => {
    const [path, target = ""] = href.split("#");
    if (path === "/system/proxy" && target === "subscriptions") {
      return pathname.startsWith("/system/proxy/subscriptions/");
    }
    return pathname === path && (target ? hash === `#${target}` : hash === "");
  };
  return (
    <div className="grid items-start gap-6 xl:grid-cols-[220px_minmax(0,1fr)]">
      <div className="system-sidebar">
        <h2 className="system-nav-title">系统</h2>
        <nav className="system-tree" aria-label="系统子导航">
          <ul className="system-tree-list">
            {systemSections.map((section) => (
              <li key={section.to} className="system-tree-item">
                <NavLink
                  to={section.to}
                  className={({ isActive }) => `system-subnav-link${isActive ? " active" : ""}`}
                >
                  {section.label}
                </NavLink>
                {section.children && (
                  <ul className="system-tree-children">
                    {section.children.map((child) => (
                      <li key={child.href}>
                        <Link
                          className={`system-tree-child-link${childActive(child.href) ? " active" : ""}`}
                          to={child.href}
                          aria-current={childActive(child.href) ? "location" : undefined}
                        >
                          {child.label}
                        </Link>
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </ul>
        </nav>
      </div>
      <div className="system-content min-w-0">
        <Outlet />
      </div>
    </div>
  );
}
