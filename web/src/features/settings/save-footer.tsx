import { type RefObject, useState } from "react";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { Button } from "../../components/primitives";
import { authApi } from "../../lib/api";
import { errorMessage, FormError } from "../models/management";

type SaveFooterProps = {
  savePending: boolean;
  saveError: unknown;
  saveConflict: boolean;
  saveNotice: string;
  saveChanges: string[];
  saveConfirmOpen: boolean;
  saveConfirmError: string;
  requiresCurrentPassword: boolean;
  currentPasswordRef: RefObject<HTMLInputElement | null>;
  onSaveConfirmOpenChange: (open: boolean) => void;
  onSaveConfirmErrorChange: (message: string) => void;
  onConfirmSave: () => void;
  onSessionCleared: () => void;
};

export function SaveFooter({
  savePending,
  saveError,
  saveConflict,
  saveNotice,
  saveChanges,
  saveConfirmOpen,
  saveConfirmError,
  requiresCurrentPassword,
  currentPasswordRef,
  onSaveConfirmOpenChange,
  onSaveConfirmErrorChange,
  onConfirmSave,
  onSessionCleared,
}: SaveFooterProps) {
  const [logoutOpen, setLogoutOpen] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const [logoutError, setLogoutError] = useState<unknown>();

  function logoutAll() {
    setLoggingOut(true);
    setLogoutError(undefined);
    void authApi
      .logout()
      .then(() => onSessionCleared())
      .catch(setLogoutError)
      .finally(() => setLoggingOut(false));
  }

  return (
    <div className="border-t border-[var(--border-quiet)] px-6 py-4">
      {saveConflict && (
        <p role="alert" className="field-error">
          设置已被其他管理员修改，已重新加载。请确认变更后再次保存。
        </p>
      )}
      {saveNotice && (
        <p role="status" className="text-sm text-[var(--success)]">
          {saveNotice}
        </p>
      )}
      {!saveConfirmOpen && <FormError error={saveConflict ? undefined : saveError} />}
      <ConfirmDialog
        trigger={
          <button type="button" tabIndex={-1} className="visually-hidden">
            确认认证设置变更
          </button>
        }
        title={requiresCurrentPassword ? "关闭本地登录？" : "确认认证设置变更？"}
        description={
          requiresCurrentPassword
            ? "关闭后只允许使用已启用且已绑定的 OIDC 身份登录；请确保已在无痕窗口验证 OIDC 登录。保存后当前会话失效，需要重新登录。"
            : `以下变更需要确认：${saveChanges.join("、")}。保存后当前会话可能失效，需要重新登录。`
        }
        open={saveConfirmOpen}
        onOpenChange={onSaveConfirmOpenChange}
        pending={savePending}
        confirmDisabled={saveConflict}
        errorId="save-confirm-error"
        error={saveConfirmError || undefined}
        confirmLabel={requiresCurrentPassword ? "验证并保存" : "确认保存"}
        onConfirm={onConfirmSave}
      >
        {requiresCurrentPassword && (
          <div className="field">
            <label htmlFor="disable-local-login-password">当前密码</label>
            <input
              id="disable-local-login-password"
              ref={currentPasswordRef}
              className="input rounded-xl"
              type="password"
              autoComplete="current-password"
              aria-describedby={
                saveConfirmError.startsWith("当前密码")
                  ? "disable-local-login-password-hint save-confirm-error"
                  : "disable-local-login-password-hint"
              }
              aria-invalid={saveConfirmError.startsWith("当前密码") || undefined}
              aria-errormessage={
                saveConfirmError.startsWith("当前密码") ? "save-confirm-error" : undefined
              }
              disabled={savePending}
              onChange={() => onSaveConfirmErrorChange("")}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  onConfirmSave();
                }
              }}
            />
            <small id="disable-local-login-password-hint" className="muted">
              仅用于验证本次操作，不会保存。
            </small>
          </div>
        )}
      </ConfirmDialog>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="muted text-xs">保存认证配置或 TTL 后当前会话会失效，需要重新登录。</p>
        <div className="flex flex-wrap gap-2">
          <Button type="submit" disabled={savePending}>
            {savePending ? "保存中…" : "保存认证设置"}
          </Button>
          <ConfirmDialog
            trigger={
              <Button variant="danger" type="button">
                强制下线所有会话
              </Button>
            }
            title="强制下线所有会话？"
            description="将递增 session_version，使所有未过期 token-ne 会话失效。Authelia 会话不受影响。"
            open={logoutOpen}
            onOpenChange={(open) => {
              setLogoutOpen(open);
              if (!open) setLogoutError(undefined);
            }}
            pending={loggingOut}
            error={logoutError ? errorMessage(logoutError) : undefined}
            confirmLabel="下线所有会话"
            onConfirm={logoutAll}
          />
        </div>
      </div>
    </div>
  );
}
