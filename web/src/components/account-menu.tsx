import { LogOut, UserRound } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { Button } from "./primitives";
import { Tooltip } from "./tooltip";

export function AccountMenu({
  username,
  pending,
  onLogout,
}: {
  username: string;
  pending: boolean;
  onLogout: () => void;
}) {
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const logout = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setOpen(false);
      trigger.current?.focus();
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  return (
    <div className="account-menu" ref={root}>
      <Tooltip content="账户菜单" side="bottom">
        <Button
          ref={trigger}
          variant="secondary"
          icon
          className="account-trigger"
          aria-label="账户菜单"
          aria-haspopup="menu"
          aria-expanded={open}
          aria-controls={open ? menuId : undefined}
          onClick={() => setOpen((value) => !value)}
          onKeyDown={(event) => {
            if (event.key !== "ArrowDown") return;
            event.preventDefault();
            setOpen(true);
            requestAnimationFrame(() => logout.current?.focus());
          }}
        >
          <UserRound size={18} aria-hidden="true" />
        </Button>
      </Tooltip>
      {open && (
        <div id={menuId} role="menu" aria-label="账户" className="account-popover">
          <div className="account-summary">
            <span className="account-avatar" aria-hidden="true">
              {username.slice(0, 1).toUpperCase()}
            </span>
            <span>
              <strong>{username}</strong>
              <small>管理员</small>
            </span>
          </div>
          <button
            ref={logout}
            type="button"
            role="menuitem"
            className="account-logout"
            disabled={pending}
            onClick={() => {
              setOpen(false);
              onLogout();
            }}
          >
            <LogOut size={16} aria-hidden="true" />
            {pending ? "退出中…" : "退出登录"}
          </button>
        </div>
      )}
    </div>
  );
}
