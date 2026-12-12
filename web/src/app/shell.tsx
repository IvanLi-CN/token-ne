import * as Dialog from "@radix-ui/react-dialog";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Menu, Monitor, Moon, Sun } from "lucide-react";
import { useEffect, useState } from "react";
import {
  Link,
  NavLink,
  Outlet,
  useLoaderData,
  useLocation,
  useNavigate,
  useNavigation,
} from "react-router";
import { AccountMenu } from "../components/account-menu";
import { BrandMark } from "../components/brand-mark";
import { CommandPanel } from "../components/command-panel";
import { Button, CloseButton, Spinner } from "../components/primitives";
import { Tooltip } from "../components/tooltip";
import { VersionBadge } from "../components/version-badge";
import { type AdminUser, authApi } from "../lib/api";
import { useAdaptiveState } from "./adaptive-state";
import { PRODUCT_NAME } from "./brand";
import { mainSections, pageTitleFor, systemChildActive, systemSections } from "./system-nav";
import { useTheme } from "./theme";

const themeModes = [
  { value: "light", label: "浅色", Icon: Sun },
  { value: "dark", label: "深色", Icon: Moon },
  { value: "system", label: "跟随系统", Icon: Monitor },
] as const;
export function AppShell() {
  const [mobileOpen, setMobileOpen] = useState(false);
  const user = useLoaderData() as AdminUser;
  const { mode, setMode } = useTheme();
  const { visit } = useAdaptiveState();
  const client = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();
  const navigationState = useNavigation();
  const sections = mainSections;
  const primarySections = sections.filter((section) => section.to !== "/system");
  const logout = useMutation({
    mutationFn: authApi.logout,
    onSuccess: () => {
      client.clear();
      void navigate("/login", { replace: true });
    },
  });
  useEffect(() => {
    visit(`${location.pathname}${location.search}`);
  }, [location.pathname, location.search, visit]);
  useEffect(() => {
    document.title = `${pageTitleFor(location.pathname)} · ${PRODUCT_NAME}`;
    document.getElementById("page-title")?.focus();
  }, [location.pathname]);
  return (
    <div className="app-shell">
      <a className="skip-link" href="#main-content">
        跳转到主要内容
      </a>
      <header className="shell-header">
        <div className="shell-header-inner">
          <Dialog.Root open={mobileOpen} onOpenChange={setMobileOpen}>
            <Dialog.Trigger asChild>
              <Button
                variant="secondary"
                icon
                className="control-pill mobile-menu-toggle"
                aria-label="打开导航菜单"
                aria-expanded={mobileOpen}
                aria-controls="mobile-navigation"
              >
                <Menu size={18} aria-hidden="true" />
              </Button>
            </Dialog.Trigger>
            <Dialog.Portal>
              <Dialog.Overlay className="dialog-overlay mobile-navigation-overlay" />
              <Dialog.Content
                id="mobile-navigation"
                className="mobile-drawer"
                aria-describedby="mobile-navigation-description"
              >
                <div className="drawer-heading">
                  <div className="drawer-heading-title">
                    <span className="brand-mark" aria-hidden="true">
                      <BrandMark size={24} />
                    </span>
                    <Dialog.Title>导航</Dialog.Title>
                  </div>
                  <Dialog.Close asChild>
                    <CloseButton label="关闭导航菜单" />
                  </Dialog.Close>
                </div>
                <Dialog.Description id="mobile-navigation-description" className="muted">
                  选择控制面页面
                </Dialog.Description>
                <nav className="mobile-navigation" aria-label="移动主导航">
                  {primarySections.map((section) => (
                    <NavLink
                      key={section.to}
                      to={section.to}
                      end={section.to === "/"}
                      onClick={() => setMobileOpen(false)}
                      className={({ isActive }) =>
                        isActive ? "mobile-link active" : "mobile-link"
                      }
                    >
                      {section.label}
                    </NavLink>
                  ))}
                  <div className="mobile-tree">
                    <NavLink
                      to="/system"
                      end
                      onClick={() => setMobileOpen(false)}
                      className={({ isActive }) =>
                        isActive ? "mobile-link active" : "mobile-link"
                      }
                    >
                      系统
                    </NavLink>
                    <ul className="mobile-nav-tree">
                      {systemSections.map((section) => (
                        <li key={section.to}>
                          <NavLink
                            to={section.to}
                            onClick={() => setMobileOpen(false)}
                            className={({ isActive }) =>
                              isActive ? "mobile-sublink active" : "mobile-sublink"
                            }
                          >
                            {section.label}
                          </NavLink>
                          {section.children && (
                            <ul className="mobile-nav-subtree">
                              {section.children.map((child) => {
                                const active = systemChildActive(
                                  child.href,
                                  location.pathname,
                                  location.hash,
                                );
                                return (
                                  <li key={child.href}>
                                    <Link
                                      to={child.href}
                                      className={`mobile-sub-sublink${active ? " active" : ""}`}
                                      aria-current={active ? "location" : undefined}
                                      onClick={() => setMobileOpen(false)}
                                    >
                                      {child.label}
                                    </Link>
                                  </li>
                                );
                              })}
                            </ul>
                          )}
                        </li>
                      ))}
                    </ul>
                  </div>
                </nav>
              </Dialog.Content>
            </Dialog.Portal>
          </Dialog.Root>
          <NavLink className="command-brand" to="/" aria-label="返回总览">
            <span className="brand-mark" aria-hidden="true">
              <BrandMark />
            </span>
          </NavLink>
          <nav className="command-nav" aria-label="主导航">
            {sections.map((section) => {
              const [pathname] = section.to.split("?");
              const isActive =
                pathname === "/"
                  ? location.pathname === "/"
                  : location.pathname === pathname || location.pathname.startsWith(`${pathname}/`);
              return (
                <NavLink
                  key={section.to}
                  to={section.to}
                  end={pathname === "/"}
                  className={isActive ? "command-link active" : "command-link"}
                >
                  <span>{section.label}</span>
                </NavLink>
              );
            })}
          </nav>
          <div className="shell-controls">
            <CommandPanel />
            <fieldset className="segmented-control theme-control">
              <legend className="visually-hidden">主题</legend>
              {themeModes.map(({ value, label, Icon }) => (
                <Tooltip key={value} content={label} side="bottom">
                  <button
                    type="button"
                    aria-label={label}
                    aria-pressed={mode === value}
                    onClick={() => setMode(value)}
                  >
                    <Icon size={15} aria-hidden="true" />
                    <span className="theme-control-label">{label}</span>
                  </button>
                </Tooltip>
              ))}
            </fieldset>
            <AccountMenu
              username={user.username}
              pending={logout.isPending}
              onLogout={() => logout.mutate()}
            />
          </div>
        </div>
      </header>
      {logout.isError && (
        <p role="alert" className="logout-error">
          退出失败，请重试。
        </p>
      )}
      <main
        id="main-content"
        tabIndex={-1}
        className="main-content"
        aria-busy={navigationState.state !== "idle"}
      >
        {navigationState.state !== "idle" && <Spinner label="正在切换页面" />}
        <Outlet />
      </main>
      <footer className="system-footer">
        <span>控制面</span>
        <VersionBadge />
      </footer>
    </div>
  );
}
