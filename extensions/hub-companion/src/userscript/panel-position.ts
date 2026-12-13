/**
 * Launcher position for the HUB launcher. Only the launcher moves; the panel it
 * opens stays a right-bottom overlay. Coordinates are the launcher's `right` and
 * `bottom` insets so a restored position survives a viewport resize.
 */
import type { KeyValueStore } from "../core/ports";

export interface SnappedPosition {
  right: number;
  bottom: number;
}

export const LAUNCHER_POSITION_KEY = "hubCompanion.launcherPosition";
const STORAGE_KEY = LAUNCHER_POSITION_KEY;
/**
 * The launcher itself lives in the bottom-right corner, so a drag may start
 * anywhere on it. Instead, the *result* position keeps this margin from the
 * viewport edges, guaranteeing the launcher can always be grabbed again.
 */
const EDGE_GAP = 4;

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(Math.max(value, min), max);
}

/** `null` when the stored value is absent or not a finite pair; never "0,0" as a fallback. */
export function parseStoredPosition(raw: string | null): SnappedPosition | null {
  if (!raw) return null;
  const parts = raw.split(",");
  if (parts.length !== 2) return null;
  const right = Number(parts[0]);
  const bottom = Number(parts[1]);
  if (!Number.isFinite(right) || !Number.isFinite(bottom)) return null;
  return { right, bottom };
}

export function serializePosition(position: SnappedPosition): string {
  return `${Math.round(position.right)},${Math.round(position.bottom)}`;
}

/** Keep a launcher of `size` inside the viewport, measured from the right/bottom edges. */
export function clampPosition(
  position: SnappedPosition,
  size: { width: number; height: number },
  viewport: { width: number; height: number },
): SnappedPosition {
  return {
    right: clamp(position.right, EDGE_GAP, Math.max(EDGE_GAP, viewport.width - size.width - EDGE_GAP)),
    bottom: clamp(position.bottom, EDGE_GAP, Math.max(EDGE_GAP, viewport.height - size.height - EDGE_GAP)),
  };
}

/** Launcher size from its own box when it is mounted, else a 44px safe default. */
export function launcherSize(rect: { width: number; height: number } | null): {
  width: number;
  height: number;
} {
  if (!rect || rect.width <= 0 || rect.height <= 0) return { width: 44, height: 44 };
  return { width: rect.width, height: rect.height };
}

export interface DragSession {
  /** Pointer position when the drag started (client coordinates). */
  x: number;
  y: number;
  /** Launcher insets when the drag started. */
  right: number;
  bottom: number;
}

/** Drag delta is inverted: moving the pointer left grows the right inset. */
export function dragTo(
  session: DragSession,
  pointer: { x: number; y: number },
  size: { width: number; height: number },
  viewport: { width: number; height: number },
): SnappedPosition {
  return clampPosition(
    {
      right: session.right - (pointer.x - session.x),
      bottom: session.bottom - (pointer.y - session.y),
    },
    size,
    viewport,
  );
}

/**
 * Hysteresis: a click that drifts must not turn into a drag, and a drag that
 * returns near its origin must not fire the click that opens the panel.
 */
export function exceedsDragThreshold(session: DragSession, pointer: { x: number; y: number }): boolean {
  return Math.hypot(pointer.x - session.x, pointer.y - session.y) > 4;
}

export function writeStoredPosition(store: KeyValueStore, position: SnappedPosition): void {
  try {
    store.set(STORAGE_KEY, serializePosition(position));
  } catch {
    // A full or disabled GM store must not break dragging; the position just resets.
  }
}

export function readStoredPosition(store: KeyValueStore): SnappedPosition | null {
  try {
    return parseStoredPosition(store.get(STORAGE_KEY));
  } catch {
    return null;
  }
}

export function clearStoredPosition(store: KeyValueStore): void {
  try {
    store.remove(STORAGE_KEY);
  } catch {
    // Ignore: the next read falls back to the default corner.
  }
}
