import * as Popover from "@radix-ui/react-popover";
import { type ReactElement, type ReactNode, useEffect, useRef, useState } from "react";

const CLOSE_DELAY_MS = 120;

/**
 * The console's large-panel surface. Short hints stay on `Tooltip`; structured
 * content that needs to be read as a panel uses this light, persistent popover.
 * It opens on hover, click, or keyboard activation; moving the pointer into the
 * panel keeps it open.
 */
export function PanelPopover({
  children,
  content,
  label,
  side = "bottom",
  align = "start",
}: {
  children: ReactElement;
  content: ReactNode;
  /** Accessible name for the dialog role Radix gives the content. */
  label: string;
  side?: "top" | "right" | "bottom" | "left";
  align?: "start" | "center" | "end";
}) {
  const [open, setOpen] = useState(false);
  const closeTimer = useRef<number | null>(null);
  const pointerOpened = useRef(false);

  const clearClose = () => {
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  };
  const scheduleClose = () => {
    clearClose();
    closeTimer.current = window.setTimeout(() => {
      closeTimer.current = null;
      setOpen(false);
    }, CLOSE_DELAY_MS);
  };
  const openFromPointer = () => {
    pointerOpened.current = true;
    clearClose();
    setOpen(true);
  };

  useEffect(
    () => () => {
      if (closeTimer.current !== null) window.clearTimeout(closeTimer.current);
    },
    [],
  );

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger
        asChild
        onPointerEnter={(event) => {
          if (event.pointerType !== "touch") openFromPointer();
        }}
        onPointerLeave={(event) => {
          if (event.pointerType !== "touch") scheduleClose();
        }}
        onClick={() => {
          // A click or keyboard activation may move focus into the panel; only
          // a pure hover open suppresses the automatic focus move.
          pointerOpened.current = false;
        }}
      >
        {children}
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          className="panel-popover"
          side={side}
          align={align}
          sideOffset={8}
          collisionPadding={8}
          aria-label={label}
          onOpenAutoFocus={(event) => {
            if (pointerOpened.current) event.preventDefault();
          }}
          onPointerEnter={(event) => {
            if (event.pointerType !== "touch") clearClose();
          }}
          onPointerLeave={(event) => {
            if (event.pointerType !== "touch") scheduleClose();
          }}
        >
          {content}
          <Popover.Arrow className="panel-popover-arrow" />
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
