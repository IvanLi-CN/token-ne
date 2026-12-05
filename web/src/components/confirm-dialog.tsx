import * as Dialog from "@radix-ui/react-dialog";
import type { ReactNode, RefObject } from "react";
import { Button } from "./primitives";

export function ConfirmDialog({
  trigger,
  title,
  description,
  children,
  onConfirm,
  pending = false,
  confirmDisabled = false,
  error,
  errorId,
  actions,
  confirmLabel = "确认",
  open,
  onOpenChange,
  restoreFocusTo,
}: {
  trigger?: ReactNode;
  title: string;
  description: string;
  children?: ReactNode;
  onConfirm: () => void;
  pending?: boolean;
  confirmDisabled?: boolean;
  error?: string;
  errorId?: string;
  /** Replaces the default cancel/confirm row, e.g. for background progress. */
  actions?: ReactNode;
  confirmLabel?: string;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** A controlled dialog has no trigger; return focus to the control that opened it. */
  restoreFocusTo?: RefObject<HTMLElement | null>;
}) {
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!pending) onOpenChange?.(next);
      }}
    >
      {trigger ? <Dialog.Trigger asChild>{trigger}</Dialog.Trigger> : null}
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content
          className="dialog-content"
          onEscapeKeyDown={(event) => {
            if (pending) event.preventDefault();
          }}
          onPointerDownOutside={(event) => {
            if (pending) event.preventDefault();
          }}
          onCloseAutoFocus={(event) => {
            if (!trigger && restoreFocusTo?.current) {
              event.preventDefault();
              restoreFocusTo.current.focus();
            }
          }}
        >
          <Dialog.Title>{title}</Dialog.Title>
          <Dialog.Description>{description}</Dialog.Description>
          {children}
          {error && (
            <p id={errorId} role="alert" aria-atomic="true" className="field-error">
              {error}
            </p>
          )}
          {actions ? (
            <div className="dialog-actions">{actions}</div>
          ) : (
            <div className="dialog-actions">
              <Dialog.Close asChild>
                <Button variant="secondary" disabled={pending}>
                  取消
                </Button>
              </Dialog.Close>
              <Button variant="danger" disabled={pending || confirmDisabled} onClick={onConfirm}>
                {pending ? "处理中…" : confirmLabel}
              </Button>
            </div>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
