import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import { type ReactElement, type ReactNode, useEffect, useRef, useState } from "react";

const LONG_PRESS_MS = 450;

/**
 * One tooltip primitive for the console. Radix supplies hover/focus behaviour;
 * the pointer timer adds long-press on touch, where hover does not exist.
 */
export function Tooltip({
  children,
  content,
  side = "top",
  align = "center",
  delayDuration = 300,
}: {
  children: ReactElement;
  content: ReactNode;
  side?: "top" | "right" | "bottom" | "left";
  align?: "start" | "center" | "end";
  delayDuration?: number;
}) {
  const [open, setOpen] = useState(false);
  const timer = useRef<number | null>(null);

  const clearTimer = () => {
    if (timer.current !== null) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
  };
  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    },
    [],
  );

  return (
    <TooltipPrimitive.Provider delayDuration={delayDuration} skipDelayDuration={200}>
      <TooltipPrimitive.Root open={open} onOpenChange={setOpen}>
        <TooltipPrimitive.Trigger
          asChild
          onPointerDown={(event) => {
            if (event.pointerType === "mouse") return;
            clearTimer();
            timer.current = window.setTimeout(() => setOpen(true), LONG_PRESS_MS);
          }}
          onPointerUp={() => {
            clearTimer();
            setOpen(false);
          }}
          onPointerLeave={() => {
            clearTimer();
            setOpen(false);
          }}
          onPointerCancel={() => {
            clearTimer();
            setOpen(false);
          }}
          onContextMenu={(event) => {
            if (timer.current !== null) event.preventDefault();
          }}
        >
          {children}
        </TooltipPrimitive.Trigger>
        <TooltipPrimitive.Portal>
          <TooltipPrimitive.Content
            className="tooltip-content"
            side={side}
            align={align}
            sideOffset={8}
            collisionPadding={8}
          >
            {content}
            <TooltipPrimitive.Arrow className="tooltip-arrow" />
          </TooltipPrimitive.Content>
        </TooltipPrimitive.Portal>
      </TooltipPrimitive.Root>
    </TooltipPrimitive.Provider>
  );
}
