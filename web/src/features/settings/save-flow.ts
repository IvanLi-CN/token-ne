import type { QueryClient } from "@tanstack/react-query";
import type { RefObject } from "react";
import type { NavigateFunction } from "react-router";
import { ApiError, type AuthSettings, type AuthSettingsInput } from "../../lib/api";
import { queryKeys } from "../../lib/query-client";
import { errorMessage } from "../models/management";

export type SaveFlowContext = {
  settings: AuthSettings | undefined;
  client: QueryClient;
  navigate: NavigateFunction;
  currentPasswordRef: RefObject<HTMLInputElement | null>;
  submittedChangeRef: RefObject<boolean>;
  setSaveConflict: (value: boolean) => void;
  setSaveNotice: (value: string) => void;
  setSaveConfirmError: (value: string) => void;
  setSaveConfirmOpen: (value: boolean) => void;
  setPendingSave: (value: AuthSettingsInput | undefined) => void;
  refetch: () => void;
};

export function handleSaveSuccess(value: AuthSettings, context: SaveFlowContext) {
  context.setSaveConflict(false);
  if (value.revision === context.settings?.revision || !context.submittedChangeRef.current) {
    context.client.setQueryData(queryKeys.authSettings, value);
    context.setSaveNotice("没有需要保存的变更，当前会话保持有效。");
    context.setSaveConfirmError("");
    context.setSaveConfirmOpen(false);
    context.setPendingSave(undefined);
    if (context.currentPasswordRef.current) context.currentPasswordRef.current.value = "";
    return;
  }
  context.setSaveConfirmError("");
  context.setSaveConfirmOpen(false);
  context.setPendingSave(undefined);
  if (context.currentPasswordRef.current) context.currentPasswordRef.current.value = "";
  context.client.clear();
  void context.navigate("/login?returnTo=%2Fsystem%2Fsettings", { replace: true });
}

export function handleSaveError(error: unknown, context: SaveFlowContext) {
  const passwordRejected =
    error instanceof ApiError && error.details.some((field) => field.path === "current_password");
  if (context.currentPasswordRef.current) context.currentPasswordRef.current.value = "";
  if (passwordRejected) {
    context.setSaveConfirmError("当前密码不正确，请重新输入。");
  } else if (error instanceof ApiError && error.status === 409) {
    context.setSaveConflict(true);
    context.setSaveConfirmError(
      "设置已被其他管理员修改，已重新加载最新设置；请取消对话框并确认后重新保存。",
    );
    context.refetch();
  } else {
    context.setSaveConfirmError(errorMessage(error) ?? "保存认证设置失败，请重试。");
  }
}
