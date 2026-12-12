import { type PointerEvent as ReactPointerEvent, useCallback, useEffect, useRef, useState } from "react";
import type { KeyValueStore } from "../../core/ports";
import {
  LAUNCHER_POSITION_KEY,
  clearStoredPosition,
  clampPosition,
  dragTo,
  exceedsDragThreshold,
  launcherSize,
  readStoredPosition,
  type DragSession,
  type SnappedPosition,
  serializePosition,
} from "../panel-position";

export interface LauncherDrag {
  /** `null` keeps the CSS default corner (right: 20px; bottom: 20px). */
  position: SnappedPosition | null;
  dragging: boolean;
  /** True once the pointer moved past the click threshold; the click handler must not open the panel. */
  wasDragged: () => boolean;
  onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
  onPointerMove: (event: ReactPointerEvent<HTMLElement>) => void;
  onPointerUp: (event: ReactPointerEvent<HTMLElement>) => void;
  onPointerCancel: (event: ReactPointerEvent<HTMLElement>) => void;
  reset: () => void;
}

export function useLauncherDrag(store: KeyValueStore): LauncherDrag {
  const [position, setPosition] = useState<SnappedPosition | null>(() => readStoredPosition(store));
  const [dragging, setDragging] = useState(false);
  const session = useRef<DragSession | null>(null);
  const moved = useRef(false);
  const latest = useRef<SnappedPosition | null>(position);

  const apply = useCallback(
    (next: SnappedPosition) => {
      latest.current = next;
      setPosition(next);
    },
    [],
  );

  // A window shrink can park a restored launcher outside the viewport; pull it in.
  useEffect(() => {
    const onResize = () => {
      const current = latest.current;
      if (!current) return;
      const next = clampPosition(current, launcherSize(null), {
        width: window.innerWidth,
        height: window.innerHeight,
      });
      if (next.right === current.right && next.bottom === current.bottom) return;
      latest.current = next;
      setPosition(next);
      store.set(LAUNCHER_POSITION_KEY, serializePosition(next));
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [store]);

  const onPointerDown = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    if (event.button !== 0) return;
    const box = event.currentTarget.getBoundingClientRect();
    const start = clampPosition(
      latest.current ?? { right: viewport.width - box.right, bottom: viewport.height - box.bottom },
      launcherSize(box),
      viewport,
    );
    session.current = { x: event.clientX, y: event.clientY, right: start.right, bottom: start.bottom };
    moved.current = false;
    // Capture is an optimization, not the mechanism: a synthetic or already-released
    // pointer throws here, and the shadow subtree would lose the move events.
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Moves still arrive while the pointer stays over the launcher.
    }
  }, []);

  const onPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      const start = session.current;
      if (!start || (!moved.current && !exceedsDragThreshold(start, { x: event.clientX, y: event.clientY }))) return;
      if (!moved.current) {
        moved.current = true;
        setDragging(true);
      }
      event.preventDefault();
      const box = event.currentTarget.getBoundingClientRect();
      apply(
        dragTo(start, { x: event.clientX, y: event.clientY }, launcherSize(box), {
          width: window.innerWidth,
          height: window.innerHeight,
        }),
      );
    },
    [apply],
  );

  const release = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    session.current = null;
    setDragging(false);
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      // Capture was never acquired; nothing to release.
    }
  }, []);

  const onPointerUp = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      const dragged = moved.current && latest.current !== null;
      release(event);
      if (dragged && latest.current) store.set(LAUNCHER_POSITION_KEY, serializePosition(latest.current));
    },
    [release, store],
  );

  const onPointerCancel = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      release(event);
      if (latest.current) store.set(LAUNCHER_POSITION_KEY, serializePosition(latest.current));
    },
    [release, store],
  );

  const wasDragged = useCallback(() => moved.current, []);

  const reset = useCallback(() => {
    clearStoredPosition(store);
    latest.current = null;
    setPosition(null);
  }, [store]);

  return {
    position,
    dragging,
    wasDragged,
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onPointerCancel,
    reset,
  };
}
