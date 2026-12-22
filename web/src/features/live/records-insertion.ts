import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { StreamRow } from "./records-stream";

/** Minimum gap between two visual row insertions. */
export const INSERT_GAP_MS = 300;
/** A backlog larger than this is adopted in one go instead of one row per gap. */
export const INSERT_FLUSH_PENDING = 10;
/** The oldest pending row is adopted after this long, bounding the visual lag. */
export const INSERT_MAX_LAG_MS = 1_000;
/** Entrance/move motion of one row. */
export const INSERT_MOTION_MS = 200;
export const INSERT_MOTION_EASING = "cubic-bezier(0.16, 1, 0.3, 1)";
/** A reset (filter, limit, terminal-only) adopts instantly for this long. */
const INSERT_SUPPRESS_MS = 1_000;

export interface InsertionState {
  /** Rows currently rendered, in merged display order. */
  displayed: StreamRow[];
  /** Rows already in the merged payload but not released yet. */
  pending: StreamRow[];
  lastReleasedAt: number;
  /** When the current backlog started waiting; bounds the visual lag. */
  pendingSince: number | null;
  initialized: boolean;
}

export interface InsertionPlan {
  state: InsertionState;
  /** One row was released and should animate in. */
  released: boolean;
  /** The backlog was adopted in one go; do not animate the batch. */
  flushed: boolean;
}

function emptyState(): InsertionState {
  return {
    displayed: [],
    pending: [],
    lastReleasedAt: 0,
    pendingSince: null,
    initialized: false,
  };
}

/** Adopt every merged row immediately, with no entrance motion. */
export function adoptAllRows(rows: readonly StreamRow[], at: number): InsertionState {
  return {
    displayed: [...rows],
    pending: [],
    // The first genuinely new row after a reset enters immediately.
    lastReleasedAt: at - INSERT_GAP_MS,
    pendingSince: null,
    initialized: true,
  };
}

/**
 * Fold the latest merged rows into the displayed set. A row whose key changed
 * but whose identity is still present (in-flight -> terminal) keeps its old
 * row as a placeholder until the replacement is released, so the table never
 * blinks the request out of existence.
 */
function reconcile(state: InsertionState, rows: readonly StreamRow[], at: number): InsertionState {
  const byKey = new Map(rows.map((row) => [row.key, row]));
  const byIdentity = new Map<string, StreamRow[]>();
  for (const row of rows) {
    const group = byIdentity.get(row.identity);
    if (group) group.push(row);
    else byIdentity.set(row.identity, [row]);
  }
  const displayed: StreamRow[] = [];
  const consumedKeys = new Set<string>();
  for (const row of state.displayed) {
    const same = byKey.get(row.key);
    if (same) {
      displayed.push(same);
      consumedKeys.add(same.key);
      continue;
    }
    // In-flight -> terminal is an in-place update: keep the displayed row's
    // key, position and DOM, and only swap its content to the terminal row.
    // Only in-flight rows may be replaced; a terminal row leaving the window
    // must not be repainted with another event sharing its request_id.
    const candidates = byIdentity.get(row.identity) ?? [];
    const replacement =
      row.kind === "inflight"
        ? candidates.find((candidate) => !consumedKeys.has(candidate.key))
        : candidates.find(
            (candidate) =>
              candidate.kind === "terminal" && candidate.record.event_id === row.record.event_id,
          );
    if (replacement) {
      displayed.push({ ...replacement, key: row.key });
      consumedKeys.add(replacement.key);
    }
  }
  const displayedKeys = new Set(displayed.map((row) => row.key));
  const pending = rows.filter((row) => !displayedKeys.has(row.key) && !consumedKeys.has(row.key));
  return {
    ...state,
    displayed,
    pending,
    pendingSince: pending.length === 0 ? null : (state.pendingSince ?? at),
  };
}

function rankMap(rows: readonly StreamRow[]): (row: StreamRow) => number {
  const byKey = new Map(rows.map((row, index) => [row.key, index]));
  const byEventId = new Map<string, number>();
  const byIdentity = new Map<string, number>();
  rows.forEach((row, index) => {
    if (row.kind === "terminal" && !byEventId.has(row.record.event_id)) {
      byEventId.set(row.record.event_id, index);
    }
    if (!byIdentity.has(row.identity)) byIdentity.set(row.identity, index);
  });
  return (row) =>
    byKey.get(row.key) ??
    (row.kind === "terminal" ? byEventId.get(row.record.event_id) : undefined) ??
    byIdentity.get(row.identity) ??
    Number.MAX_SAFE_INTEGER;
}

function releaseOne(state: InsertionState, rows: readonly StreamRow[], at: number): InsertionState {
  const next = state.pending[0];
  if (!next) return state;
  const rankOf = rankMap(rows);
  const target = rankOf(next);
  const displayed = state.displayed.filter((row) => row.key !== next.key);
  let index = displayed.length;
  for (let i = 0; i < displayed.length; i += 1) {
    if (rankOf(displayed[i]) > target) {
      index = i;
      break;
    }
  }
  displayed.splice(index, 0, next);
  const pending = state.pending.slice(1);
  return {
    ...state,
    displayed,
    pending,
    lastReleasedAt: at,
    pendingSince: pending.length === 0 ? null : state.pendingSince,
  };
}

/**
 * Reconcile and release at most one row. A backlog that would lag the table by
 * more than `INSERT_MAX_LAG_MS`, or that exceeds `INSERT_FLUSH_PENDING`, is
 * adopted in one go so the visible list never trails the data indefinitely.
 */
export function planInsertion(
  state: InsertionState,
  rows: readonly StreamRow[],
  at: number,
): InsertionPlan {
  let next = reconcile(state, rows, at);
  const stale = next.pendingSince !== null && at - next.pendingSince >= INSERT_MAX_LAG_MS;
  if (next.pending.length > INSERT_FLUSH_PENDING || stale) {
    return { state: adoptAllRows(rows, at), released: false, flushed: true };
  }
  if (next.pending.length > 0 && at - next.lastReleasedAt >= INSERT_GAP_MS) {
    next = releaseOne(next, rows, at);
    return { state: next, released: true, flushed: false };
  }
  return { state: next, released: false, flushed: false };
}

export function nextReleaseDelay(state: InsertionState, at: number): number | null {
  if (state.pending.length === 0) return null;
  return Math.max(0, INSERT_GAP_MS - (at - state.lastReleasedAt));
}

export interface RecordInsertionOptions {
  /** At least one topic payload is available. */
  enabled: boolean;
  paused: boolean;
  /** Serialized filters/limit/terminal-only identity; a change adopts instantly. */
  resetKey: string;
}

export interface RecordInsertion {
  rows: StreamRow[];
  /** Bumps once per released row; the motion hook keys its animations on it. */
  releaseVersion: number;
}

/**
 * Lagging view of the merged records stream. New rows are released one at a
 * time at `INSERT_GAP_MS`, so a burst presses into the list at a stable rate
 * instead of appearing in one jump. Row content (phase, elapsed, terminal
 * fields) updates immediately for rows that are already displayed.
 */
export function useRecordInsertion(
  rows: readonly StreamRow[],
  options: RecordInsertionOptions,
): RecordInsertion {
  const { enabled, paused, resetKey } = options;
  const stateRef = useRef<InsertionState>(emptyState());
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const [, forceRender] = useState(0);
  const [releaseVersion, setReleaseVersion] = useState(0);
  const timerRef = useRef<number | null>(null);
  const resetRef = useRef(resetKey);
  const pausedRef = useRef(paused);
  const suppressUntilRef = useRef(0);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const schedule = useCallback(() => {
    clearTimer();
    const delay = nextReleaseDelay(stateRef.current, Date.now());
    if (delay === null) return;
    timerRef.current = window.setTimeout(
      () => {
        timerRef.current = null;
        const plan = planInsertion(stateRef.current, rowsRef.current, Date.now());
        stateRef.current = plan.state;
        if (plan.released) setReleaseVersion((value) => value + 1);
        // A stale-backlog flush rewrites the displayed set without a release;
        // it still needs a render, otherwise the adopted rows stay invisible
        // until some unrelated update.
        if (plan.released || plan.flushed) forceRender((value) => value + 1);
        schedule();
      },
      Math.max(16, delay),
    );
  }, [clearTimer]);

  useLayoutEffect(() => {
    if (!enabled) {
      clearTimer();
      return;
    }
    const at = Date.now();
    if (paused) {
      clearTimer();
      if (stateRef.current.pending.length > 0) {
        stateRef.current = { ...stateRef.current, pending: [], pendingSince: null };
      }
      pausedRef.current = true;
      return;
    }
    if (pausedRef.current) {
      pausedRef.current = false;
      stateRef.current = adoptAllRows(rows, at);
      forceRender((value) => value + 1);
      return;
    }
    if (resetKey !== resetRef.current) {
      resetRef.current = resetKey;
      suppressUntilRef.current = at + INSERT_SUPPRESS_MS;
    }
    if (!stateRef.current.initialized || at < suppressUntilRef.current) {
      stateRef.current = adoptAllRows(rows, at);
      forceRender((value) => value + 1);
      return;
    }
    const before = stateRef.current;
    const plan = planInsertion(before, rows, at);
    stateRef.current = plan.state;
    if (plan.released) setReleaseVersion((value) => value + 1);
    const contentChanged =
      plan.state.displayed.length !== before.displayed.length ||
      plan.state.displayed.some((row, index) => row !== before.displayed[index]);
    if (contentChanged) forceRender((value) => value + 1);
    schedule();
  }, [clearTimer, enabled, paused, resetKey, rows, schedule]);

  useEffect(() => clearTimer, [clearTimer]);

  return { rows: stateRef.current.displayed, releaseVersion };
}

function playRow(
  element: HTMLElement,
  animations: Map<HTMLElement, Animation>,
  delta: number,
  enter: boolean,
): void {
  if (typeof element.animate !== "function") return;
  animations.get(element)?.cancel();
  const animation = element.animate(
    [
      { transform: `translateY(${delta}px)`, opacity: enter ? 0.35 : 1 },
      { transform: "translateY(0)", opacity: 1 },
    ],
    { duration: INSERT_MOTION_MS, easing: INSERT_MOTION_EASING },
  );
  animations.set(element, animation);
  const forget = () => {
    if (animations.get(element) === animation) animations.delete(element);
  };
  animation.onfinish = forget;
  animation.oncancel = forget;
}

/**
 * FLIP the visible rows whenever a row is released: the new row slides in from
 * one row above while every visible row below it settles down by the same
 * amount. Layout positions are measured in scroll-content coordinates, so a
 * plain scroll never triggers motion. Scroll compensation or browser scroll
 * anchoring (which moves `scrollTop` in the same commit) suppresses it too:
 * the reading position already stayed put, so animating would double the shift.
 */
export function useInsertionMotion(
  hostRef: RefObject<HTMLElement | null>,
  rows: readonly StreamRow[],
  releaseVersion: number,
): void {
  const positions = useRef(new Map<string, number>());
  const versionRef = useRef(releaseVersion);
  const scrollRef = useRef<{ top: number; page: number } | null>(null);
  const animations = useRef(new Map<HTMLElement, Animation>());

  useLayoutEffect(() => {
    // The records table grows with the page; the `.table-scroll` section is
    // the stable measurement host for both the page-flow and windowed cases.
    const host = hostRef.current?.querySelector<HTMLElement>(".table-scroll");
    if (!host) return;
    const scrollTop = host.scrollTop;
    const pageY = window.scrollY;
    // Scroll compensation (inner or page) and browser scroll anchoring move
    // the scroll position in the same commit; the reading position already
    // stayed put, so skip the FLIP instead of shifting it twice.
    const scrolled =
      scrollRef.current !== null &&
      (scrollRef.current.top !== scrollTop || scrollRef.current.page !== pageY);
    scrollRef.current = { top: scrollTop, page: pageY };
    const reducedMotion =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const animate = releaseVersion !== versionRef.current && !scrolled && !reducedMotion;
    versionRef.current = releaseVersion;
    const hostTop = host.getBoundingClientRect().top;
    const next = new Map<string, number>();
    const entries: Array<{ element: HTMLElement; top: number; key: string }> = [];
    for (const element of host.querySelectorAll<HTMLElement>("tr[data-row-index]")) {
      const index = Number(element.dataset.rowIndex);
      const row = rows[index];
      if (!row) continue;
      const top = element.getBoundingClientRect().top - hostTop + scrollTop;
      next.set(row.key, top);
      entries.push({ element, top, key: row.key });
    }
    if (animate) {
      for (const { element, top, key } of entries) {
        const previous = positions.current.get(key);
        if (previous === undefined) {
          playRow(element, animations.current, -Math.max(element.offsetHeight, 1), true);
        } else if (Math.abs(previous - top) > 0.5) {
          playRow(element, animations.current, previous - top, false);
        }
      }
    }
    positions.current = next;
  }, [hostRef, rows, releaseVersion]);
}
