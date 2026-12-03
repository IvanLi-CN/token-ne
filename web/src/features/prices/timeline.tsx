import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { FieldFailure } from "../../components/field-errors";
import { Money } from "../../components/price";
import { Button, StatusBadge, Switch } from "../../components/primitives";
import {
  ApiError,
  type Billing,
  type PriceTimeline,
  type PriceTimelineInput,
  type PriceTimelineSegment,
  pricesApi,
} from "../../lib/api";
import { formatHour } from "../../lib/format";
import { queryKeys } from "../../lib/query-client";
import { ActionGroup, Editor, errorMessage, Field } from "../models/management";
import { priceFields, sourceLabels } from "./profiles";

const DAY = 86_400_000;
const MIN = 60_000;
const HOUR = 3_600_000;
const MIN_VIEW = 60 * MIN;
const MAX_VIEW = 3650 * DAY;

function shiftMonths(date: Date, months: number): Date {
  const shifted = new Date(date.getTime());
  const day = shifted.getDate();
  shifted.setDate(1);
  shifted.setMonth(shifted.getMonth() + months);
  const daysInMonth = new Date(shifted.getFullYear(), shifted.getMonth() + 1, 0).getDate();
  shifted.setDate(Math.min(day, daysInMonth));
  return shifted;
}

/** Default view: the previous 11 months plus the next month. */
function defaultViewport(): { start: number; end: number } {
  const now = new Date();
  return { start: shiftMonths(now, -11).getTime(), end: shiftMonths(now, 1).getTime() };
}

type DraftSegment = PriceTimelineSegment & { uid: string; draft?: boolean };

let segmentSeq = 0;

function newDraftUid(): string {
  segmentSeq += 1;
  return `draft-${Date.now()}-${segmentSeq}`;
}

function cloneSegment(seg: PriceTimelineSegment & { uid?: string }): DraftSegment {
  return {
    ...seg,
    uid: seg.uid ?? seg.id ?? newDraftUid(),
    tiers: seg.tiers?.map((tier) => ({ ...tier })),
  };
}

function billingValue(seg: PriceTimelineSegment, key: string): number | null | undefined {
  return (seg as unknown as Record<string, number | null | undefined>)[key];
}

function withBilling(_seg: DraftSegment, key: string, value: number | null): Partial<DraftSegment> {
  return { [key]: value } as Partial<DraftSegment>;
}

function snapLocalHour(value: number): number {
  const date = new Date(value);
  date.setSeconds(0, 0);
  if (date.getMinutes() >= 30) date.setHours(date.getHours() + 1);
  date.setMinutes(0, 0, 0);
  return date.getTime();
}

function ms(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function iso(value: number): string {
  return new Date(value).toISOString();
}

function localInput(value: string | null | undefined): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const local = new Date(date.getTime() - date.getTimezoneOffset() * MIN);
  return local.toISOString().slice(0, 16);
}

function fromLocalInput(value: string): string {
  if (!value) return "";
  return new Date(value).toISOString();
}

function segmentEnd(segments: DraftSegment[], index: number, fallback: number): number {
  const explicit = ms(segments[index]?.valid_to);
  const next = index + 1 < segments.length ? ms(segments[index + 1].valid_from) : null;
  if (next === null) return explicit ?? fallback;
  return explicit !== null && explicit < next ? explicit : next;
}

function isCurrentIndex(segments: DraftSegment[], index: number, now: number): boolean {
  const start = ms(segments[index]?.valid_from);
  return (
    start !== null && start <= now && segmentEnd(segments, index, Number.POSITIVE_INFINITY) > now
  );
}

function overlapsWindowIndex(
  segments: DraftSegment[],
  index: number,
  start: number,
  end: number,
): boolean {
  const segStart = ms(segments[index]?.valid_from) ?? start;
  const segEnd = segmentEnd(segments, index, end);
  return segEnd > start && segStart < end;
}

function pickBilling(seg: PriceTimelineSegment): Billing {
  return {
    input_usd_per_mtok: seg.input_usd_per_mtok,
    cached_input_usd_per_mtok: seg.cached_input_usd_per_mtok,
    cache_write_usd_per_mtok: seg.cache_write_usd_per_mtok,
    audio_input_usd_per_mtok: seg.audio_input_usd_per_mtok,
    audio_output_usd_per_mtok: seg.audio_output_usd_per_mtok,
    reasoning_usd_per_mtok: seg.reasoning_usd_per_mtok,
    output_usd_per_mtok: seg.output_usd_per_mtok,
    image_input_usd_per_mtok: seg.image_input_usd_per_mtok,
    cached_image_input_usd_per_mtok: seg.cached_image_input_usd_per_mtok,
    image_output_usd_per_mtok: seg.image_output_usd_per_mtok,
    tiers: seg.tiers?.map((tier) => ({ ...tier })),
  };
}

function TimelineStrip({
  segments,
  selected,
  onSelect,
  onMove,
  onDragState,
  onViewportChange,
  allowHistory,
  now,
  windowStart,
  windowEnd,
}: {
  segments: DraftSegment[];
  selected: number | null;
  onSelect: (index: number) => void;
  onMove: (uid: string, value: number) => void;
  onDragState: (dragging: boolean) => void;
  onViewportChange: (start: number, end: number) => void;
  allowHistory: boolean;
  now: number;
  windowStart: number;
  windowEnd: number;
}) {
  const strip = useRef<HTMLDivElement>(null);
  const drag = useRef<{
    uid: string;
    pointer: number;
    startX: number;
    original: number;
    width: number;
  } | null>(null);
  const span = windowEnd - windowStart;
  const view = useRef({ windowStart, windowEnd, onViewportChange });
  view.current = { windowStart, windowEnd, onViewportChange };
  const dragApi = useRef({ onMove, onDragState, span });
  dragApi.current = { onMove, onDragState, span };
  const touches = useRef(new Map<number, { x: number; y: number }>());
  const gesture = useRef<{
    distance: number;
    midX: number;
    start: number;
    span: number;
    rect: DOMRect;
  } | null>(null);
  const pan = useRef<{
    pointer: number;
    startX: number;
    start: number;
    end: number;
    rect: DOMRect;
  } | null>(null);
  const suppressClick = useRef(false);
  const editableFrom = now - 5 * MIN;
  const pct = (value: number) => ((value - windowStart) / span) * 100;
  const visible = segments
    .map((seg, index) => ({ seg, index }))
    .filter(({ index }) => overlapsWindowIndex(segments, index, windowStart, windowEnd));

  useEffect(() => {
    const element = strip.current;
    if (!element) return;
    const target = element;
    function onWheel(event: WheelEvent) {
      event.preventDefault();
      const rect = target.getBoundingClientRect();
      if (rect.width <= 0) return;
      const ratio = Math.min(Math.max((event.clientX - rect.left) / rect.width, 0), 1);
      const current = view.current;
      const oldSpan = current.windowEnd - current.windowStart;
      const factor = Math.exp(event.deltaY * 0.0015);
      const nextSpan = Math.min(Math.max(oldSpan * factor, MIN_VIEW), MAX_VIEW);
      const anchor = current.windowStart + ratio * oldSpan;
      const start = anchor - ratio * nextSpan;
      current.onViewportChange(start, start + nextSpan);
    }
    target.addEventListener("wheel", onWheel, { passive: false });
    return () => target.removeEventListener("wheel", onWheel);
  }, []);

  useEffect(() => {
    function onDragMove(event: PointerEvent) {
      const current = drag.current;
      if (!current || current.pointer !== event.pointerId) return;
      event.preventDefault();
      const delta =
        ((event.clientX - current.startX) / Math.max(current.width, 1)) * dragApi.current.span;
      dragApi.current.onMove(current.uid, current.original + delta);
    }
    function onDragEnd(event: PointerEvent) {
      const current = drag.current;
      if (!current || current.pointer !== event.pointerId) return;
      drag.current = null;
      dragApi.current.onDragState(false);
    }
    window.addEventListener("pointermove", onDragMove, { passive: false });
    window.addEventListener("pointerup", onDragEnd);
    window.addEventListener("pointercancel", onDragEnd);
    return () => {
      window.removeEventListener("pointermove", onDragMove);
      window.removeEventListener("pointerup", onDragEnd);
      window.removeEventListener("pointercancel", onDragEnd);
    };
  }, []);

  function begin(event: ReactPointerEvent<HTMLElement>, index: number) {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    const value = ms(segments[index]?.valid_from);
    if (value === null || (!allowHistory && value < editableFrom)) return;
    event.stopPropagation();
    drag.current = {
      uid: segments[index].uid,
      pointer: event.pointerId,
      startX: event.clientX,
      original: value,
      width: strip.current?.getBoundingClientRect().width ?? 1,
    };
    onDragState(true);
    onSelect(index);
  }

  function viewportPointerDown(event: ReactPointerEvent<HTMLElement>) {
    const rect = strip.current?.getBoundingClientRect();
    if (!rect) return;
    if (event.pointerType === "mouse" && event.button === 0) {
      // A normal click after a middle-button pan or a touch gesture must
      // select the segment again.
      suppressClick.current = false;
    }
    if (event.pointerType === "touch") {
      if (touches.current.size === 0) suppressClick.current = false;
      touches.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (touches.current.size === 2) {
        const ids = [...touches.current.keys()];
        const [a, b] = [...touches.current.values()];
        gesture.current = {
          distance: Math.hypot(a.x - b.x, a.y - b.y),
          midX: (a.x + b.x) / 2,
          start: windowStart,
          span,
          rect,
        };
        suppressClick.current = true;
        // Capture only once a real two-finger gesture begins; a single tap
        // must still reach the segment button and select it.
        for (const id of ids) event.currentTarget.setPointerCapture(id);
        event.preventDefault();
      }
      return;
    }
    if (event.button === 1) {
      event.preventDefault();
      pan.current = {
        pointer: event.pointerId,
        startX: event.clientX,
        start: windowStart,
        end: windowEnd,
        rect,
      };
      suppressClick.current = true;
      event.currentTarget.setPointerCapture(event.pointerId);
    }
  }

  function viewportPointerMove(event: ReactPointerEvent<HTMLElement>) {
    if (event.pointerType === "touch") {
      if (!touches.current.has(event.pointerId)) return;
      touches.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (!gesture.current || touches.current.size < 2) return;
      const [a, b] = [...touches.current.values()];
      const distance = Math.hypot(a.x - b.x, a.y - b.y);
      const midX = (a.x + b.x) / 2;
      const g = gesture.current;
      const ratioStart = Math.min(Math.max((g.midX - g.rect.left) / g.rect.width, 0), 1);
      const ratioCurrent = Math.min(Math.max((midX - g.rect.left) / g.rect.width, 0), 1);
      const nextSpan = Math.min(
        Math.max(g.span * (g.distance / Math.max(distance, 1)), MIN_VIEW),
        MAX_VIEW,
      );
      const anchor = g.start + ratioStart * g.span;
      const start = anchor - ratioCurrent * nextSpan;
      view.current.onViewportChange(start, start + nextSpan);
      suppressClick.current = true;
      event.preventDefault();
      return;
    }
    if (pan.current && pan.current.pointer === event.pointerId) {
      const p = pan.current;
      const deltaX = event.clientX - p.startX;
      const timeDelta = (-deltaX / p.rect.width) * (p.end - p.start);
      view.current.onViewportChange(p.start + timeDelta, p.end + timeDelta);
      event.preventDefault();
    }
  }

  function viewportPointerUp(event: ReactPointerEvent<HTMLElement>) {
    if (event.pointerType === "touch") {
      touches.current.delete(event.pointerId);
      if (touches.current.size < 2) gesture.current = null;
    } else if (pan.current && pan.current.pointer === event.pointerId) {
      pan.current = null;
    }
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  }

  const ticks = [0, 1, 2, 3].map((n) => windowStart + (span * n) / 3);
  const tickText = (tick: number) =>
    span <= 2 * DAY
      ? new Date(tick).toLocaleString([], {
          month: "numeric",
          day: "numeric",
          hour: "2-digit",
        })
      : new Date(tick).toLocaleDateString();

  return (
    <section
      ref={strip}
      className="relative block h-32 touch-none overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--surface)] select-none"
      aria-label="价格时间轴"
      onPointerDown={viewportPointerDown}
      onPointerMove={viewportPointerMove}
      onPointerUp={viewportPointerUp}
      onPointerCancel={viewportPointerUp}
    >
      {ticks.map((tick) => (
        <div
          key={tick}
          className="absolute top-0 bottom-0 border-l border-[var(--border)] opacity-50"
          style={{ left: `${pct(tick)}%` }}
        >
          <span className="absolute top-1 left-1 text-[10px] text-[var(--muted)]">
            {tickText(tick)}
          </span>
        </div>
      ))}
      <div
        className="pointer-events-none absolute top-0 bottom-0 z-20 w-px bg-[var(--error)]"
        style={{ left: `${pct(now)}%` }}
        title="现在"
      />
      {visible.map(({ seg, index }) => {
        const blockStart = Math.max(ms(seg.valid_from) ?? windowStart, windowStart);
        const blockEnd = Math.min(segmentEnd(segments, index, windowEnd), windowEnd);
        const left = pct(blockStart);
        const width = Math.max(0.4, pct(blockEnd) - left);
        const current = isCurrentIndex(segments, index, now);
        return (
          <button
            type="button"
            key={seg.uid}
            className="absolute top-8 bottom-3 cursor-pointer overflow-hidden rounded-lg border-2 p-2 text-left shadow-sm"
            style={{
              left: `${left}%`,
              width: `${width}%`,
              borderColor: `var(--series-${(index % 5) + 1})`,
              backgroundColor: `color-mix(in srgb, var(--series-${(index % 5) + 1}) 32%, var(--surface))`,
              outline: selected === index ? "2px solid var(--accent)" : undefined,
              outlineOffset: 1,
            }}
            onClick={(event) => {
              if (suppressClick.current) {
                event.preventDefault();
                return;
              }
              onSelect(index);
            }}
            title={`自 ${formatHour(seg.valid_from)} 起${allowHistory || blockStart >= editableFrom ? "" : "（历史，只读）"}`}
          >
            {width > 8 && (
              <div className="flex items-center gap-1 text-[11px] font-medium">
                <span>输入</span>
                <Money value={seg.input_usd_per_mtok} label="输入价格" />
              </div>
            )}
            {width > 12 && (
              <div className="mt-1 text-[11px]">
                输出 <Money value={seg.output_usd_per_mtok} label="输出价格" />
              </div>
            )}
            {current && width > 8 && (
              <div className="mt-1 text-[10px] text-[var(--accent)]">当前生效</div>
            )}
          </button>
        );
      })}
      {[...visible]
        .sort((a, b) => a.seg.uid.localeCompare(b.seg.uid))
        .map(({ seg, index }) => {
          const start = ms(seg.valid_from);
          if (start === null || start < windowStart) return null;
          const blockStart = Math.max(start, windowStart);
          if (!allowHistory && blockStart < editableFrom) return null;
          return (
            <button
              type="button"
              key={`start-${seg.uid}`}
              className="absolute top-0 bottom-0 z-30 w-3 cursor-ew-resize touch-none rounded bg-[var(--accent)] opacity-50 hover:opacity-100"
              style={{ left: `${pct(blockStart)}%`, transform: "translateX(-50%)" }}
              onPointerDown={(event) => begin(event, index)}
              aria-label="拖动价格开始时间"
            />
          );
        })}
      <div className="absolute bottom-1 left-2 text-[10px] text-[var(--muted)]">
        滚轮缩放；按住中键拖动平移；触屏双指缩放/平移。橙线为现在。
        {allowHistory ? "历史编辑已开启。" : ""}
      </div>
    </section>
  );
}

export function PriceTimelineDrawer({
  modelId,
  upstreamId,
  title,
  onClose,
  inline,
  onSaved,
  onDirtyChange,
}: {
  modelId: string;
  upstreamId?: string;
  title: string;
  onClose?: () => void;
  inline?: boolean;
  onSaved: () => Promise<void>;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const client = useQueryClient();
  const query = useQuery({
    queryKey: ["price-timeline", modelId, upstreamId ?? "global"],
    queryFn: ({ signal }) => pricesApi.timeline(modelId, upstreamId, signal),
  });
  const [segments, setSegments] = useState<DraftSegment[]>([]);
  const [version, setVersion] = useState(0);
  const [selected, setSelected] = useState<number | null>(null);
  const [dirty, setDirty] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>();
  const [confirmLocked, setConfirmLocked] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [historyMode, setHistoryMode] = useState(false);
  const [historyConfirmOpen, setHistoryConfirmOpen] = useState(false);
  const [reloadConfirmOpen, setReloadConfirmOpen] = useState(false);
  const [reason, setReason] = useState("Web 时间轴编辑");
  const [notice, setNotice] = useState<string>();
  const pendingHistory = useRef(false);
  const [viewport, setViewport] = useState(defaultViewport);
  const initialized = useRef(false);

  const loadTimeline = useCallback((data: PriceTimeline) => {
    setSegments(data.segments.map(cloneSegment));
    setVersion(data.version);
    setSelected(
      data.current
        ? data.segments.findIndex((seg) => seg.valid_from === data.current?.valid_from)
        : null,
    );
    setDirty(false);
    initialized.current = true;
  }, []);

  useEffect(() => {
    if (!query.data) return;
    if (initialized.current && dirty) return;
    loadTimeline(query.data);
  }, [query.data, dirty, loadTimeline]);

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  const now = Date.now();
  const windowStart = viewport.start;
  const windowEnd = viewport.end;
  const selectedIndex = selected ?? -1;
  const selectedSegment = selected !== null ? segments[selected] : undefined;
  const selectedStart = selectedSegment ? ms(selectedSegment.valid_from) : null;
  const selectedCurrent = selectedSegment ? isCurrentIndex(segments, selectedIndex, now) : false;
  const selectedFuture = selectedStart !== null && selectedStart >= now;
  // Only a newly inserted draft, a future segment, or an explicit history
  // edit is writable. An existing current segment is immutable at its start.
  const canEditBilling = historyMode || selectedFuture || selectedSegment?.draft === true;
  const canRemove =
    selectedSegment !== undefined &&
    segments.length > 1 &&
    (historyMode || selectedFuture || selectedSegment.draft === true);
  const affectedRange = (() => {
    const saved = query.data?.segments ?? [];
    const savedByStart = new Map(saved.map((seg) => [ms(seg.valid_from), seg]));
    const draftByStart = new Map(segments.map((seg) => [ms(seg.valid_from), seg]));
    const starts = [...new Set([...savedByStart.keys(), ...draftByStart.keys()])]
      .filter((start): start is number => start !== null)
      .sort((a, b) => a - b);
    const changed = starts.filter((start) => {
      const before = savedByStart.get(start);
      const after = draftByStart.get(start);
      if (!before || !after) return true;
      return (
        before.id !== after.id ||
        before.valid_to !== after.valid_to ||
        before.locked !== after.locked ||
        JSON.stringify(pickBilling(before)) !== JSON.stringify(pickBilling(after))
      );
    });
    if (changed.length === 0) return "影响整个时间轴。";
    const start = changed[0];
    const last = changed[changed.length - 1];
    if (start === undefined || last === undefined) return "影响整个时间轴。";
    const end = starts.find((candidate) => candidate > last);
    return `影响区间：${formatHour(iso(start))} 至 ${end ? formatHour(iso(end)) : "开放"}。`;
  })();

  function mutate(next: DraftSegment[], index?: number) {
    setSegments(next);
    setDirty(true);
    if (index !== undefined) setSelected(index);
  }

  function moveStart(uid: string, value: number) {
    if (pending) return;
    const next = segments.map(cloneSegment);
    const index = next.findIndex((seg) => seg.uid === uid);
    if (index < 0) return;
    const segment = next[index];
    const current = isCurrentIndex(next, index, now);
    const previousStart = index > 0 ? ms(next[index - 1].valid_from) : null;
    const followingStart = index + 1 < next.length ? ms(next[index + 1].valid_from) : null;
    const min = Math.max(
      historyMode ? windowStart : current ? now - 5 * MIN : now,
      previousStart === null ? Number.NEGATIVE_INFINITY : previousStart + HOUR,
    );
    const max = Math.min(
      windowEnd - MIN,
      followingStart === null ? Number.POSITIVE_INFINITY : followingStart - HOUR,
    );
    if (max <= min) return;
    const snapped = snapLocalHour(value);
    const minHour = snapLocalHour(min);
    const maxHour = snapLocalHour(max);
    const lower = minHour < min ? minHour + HOUR : minHour;
    const upper = maxHour > max ? maxHour - HOUR : maxHour;
    if (upper < lower) return;
    const clamped = Math.min(Math.max(snapped, lower), upper);
    const oldStart = ms(segment.valid_from);
    const previous = next[index - 1];
    segment.valid_from = iso(clamped);
    if (previous && oldStart !== null && ms(previous.valid_to) === oldStart) {
      previous.valid_to = null;
    }
    if (ms(segment.valid_to) !== null && (ms(segment.valid_to) ?? 0) <= clamped) {
      segment.valid_to = null;
    }
    next.sort((a, b) => (ms(a.valid_from) ?? 0) - (ms(b.valid_from) ?? 0));
    const nextIndex = next.findIndex((seg) => seg.uid === uid);
    mutate(next, nextIndex);
  }

  function resetViewport() {
    setViewport(defaultViewport());
  }

  async function reloadTimeline() {
    const fresh = await query.refetch();
    if (fresh.data) loadTimeline(fresh.data);
    setError(undefined);
  }

  function insertAtNow() {
    const at = Date.now();
    const local = new Date(at);
    local.setSeconds(0, 0);
    local.setMinutes(0, 0);
    if (at - local.getTime() > 0) local.setHours(local.getHours() + 1);
    let hour = local.getTime();
    const next = segments.map(cloneSegment);
    next.sort((a, b) => (ms(a.valid_from) ?? 0) - (ms(b.valid_from) ?? 0));
    const coveringIndex = next.findIndex((_, index) => isCurrentIndex(next, index, at));
    const coveringStart = coveringIndex >= 0 ? ms(next[coveringIndex].valid_from) : null;
    while (coveringStart !== null && hour <= coveringStart) hour += HOUR;
    while (true) {
      const existingIndex = next.findIndex((seg) => ms(seg.valid_from) === hour);
      if (existingIndex < 0) break;
      const existing = next[existingIndex];
      if (historyMode || existing.draft || (ms(existing.valid_from) ?? 0) >= at) {
        setSelected(existingIndex);
        return;
      }
      hour += HOUR;
    }
    const nowIso = iso(hour);
    const currentIndex = next.findIndex((_, index) => isCurrentIndex(next, index, hour));
    const source =
      (currentIndex >= 0 ? next[currentIndex] : next[next.length - 1]) ?? ({} as DraftSegment);
    const inserted: DraftSegment = {
      ...pickBilling(source),
      uid: newDraftUid(),
      valid_from: nowIso,
      valid_to: null,
      locked: source.locked ?? false,
      draft: true,
    };
    next.push(inserted);
    next.sort((a, b) => (ms(a.valid_from) ?? 0) - (ms(b.valid_from) ?? 0));
    mutate(
      next,
      next.findIndex((seg) => seg.uid === inserted.uid),
    );
  }

  function removeSelected() {
    if (selected === null || !canRemove) return;
    const next = segments.map(cloneSegment);
    next.splice(selected, 1);
    if (selected > 0 && selected <= next.length) {
      next[selected - 1] = { ...next[selected - 1], valid_to: null };
    }
    setSegments(next);
    setDirty(true);
    setSelected(next.length > 0 ? Math.max(0, selected - 1) : null);
  }

  function updateSelected(patch: Partial<DraftSegment>) {
    if (selected === null) return;
    let normalized = patch;
    if (patch.valid_from !== undefined) {
      const raw = ms(patch.valid_from);
      if (raw === null) return;
      const current = isCurrentIndex(segments, selected, now);
      const previousStart = selected > 0 ? ms(segments[selected - 1].valid_from) : null;
      const followingStart =
        selected + 1 < segments.length ? ms(segments[selected + 1].valid_from) : null;
      const min = Math.max(
        historyMode ? now - MAX_VIEW : current ? now - 5 * MIN : now,
        previousStart === null ? Number.NEGATIVE_INFINITY : previousStart + HOUR,
      );
      const max = Math.min(
        now + MAX_VIEW,
        followingStart === null ? Number.POSITIVE_INFINITY : followingStart - HOUR,
      );
      if (max <= min) return;
      const snapped = snapLocalHour(raw);
      const minHour = snapLocalHour(min);
      const maxHour = snapLocalHour(max);
      const lower = minHour < min ? minHour + HOUR : minHour;
      const upper = maxHour > max ? maxHour - HOUR : maxHour;
      if (upper < lower) return;
      const clamped = Math.min(Math.max(snapped, lower), upper);
      normalized = { ...patch, valid_from: iso(clamped) };
    }
    const next = segments.map(cloneSegment);
    const uid = next[selected].uid;
    const oldStart = ms(next[selected].valid_from);
    next[selected] = { ...next[selected], ...normalized };
    if (normalized.valid_from !== undefined) {
      const start = ms(next[selected].valid_from);
      const previous = selected > 0 ? next[selected - 1] : undefined;
      if (previous && oldStart !== null && ms(previous.valid_to) === oldStart) {
        previous.valid_to = null;
      }
      if (
        start !== null &&
        ms(next[selected].valid_to) !== null &&
        (ms(next[selected].valid_to) ?? 0) <= start
      ) {
        next[selected].valid_to = null;
      }
      next.sort((a, b) => (ms(a.valid_from) ?? 0) - (ms(b.valid_from) ?? 0));
      setSelected(next.findIndex((seg) => seg.uid === uid));
    }
    setSegments(next);
    setDirty(true);
  }

  async function save(confirm: boolean, confirmHistory: boolean) {
    if (pending) return;
    const sorted = [...segments].sort((a, b) => (ms(a.valid_from) ?? 0) - (ms(b.valid_from) ?? 0));
    for (let i = 0; i < sorted.length; i += 1) {
      const start = ms(sorted[i].valid_from);
      if (start === null) {
        setError(new Error("每个价格都必须有开始时间"));
        return;
      }
      if (i > 0 && start <= (ms(sorted[i - 1].valid_from) ?? 0)) {
        setError(new Error("同一个开始时间不能有两个价格"));
        return;
      }
    }
    const lockedProfile =
      query.data?.current?.locked === true ||
      (query.data?.segments ?? []).some((seg) => seg.locked);
    if (!confirm && lockedProfile) {
      pendingHistory.current = pendingHistory.current || confirmHistory;
      setHistoryConfirmOpen(false);
      setConfirmLocked(true);
      setConfirmOpen(true);
      return;
    }
    const inputs = sorted.map((seg, index) => {
      const next = sorted[index + 1];
      const keepGap =
        seg.valid_to != null &&
        (next == null || (ms(seg.valid_to) ?? 0) < (ms(next.valid_from) ?? 0));
      return {
        ...pickBilling(seg),
        valid_from: seg.valid_from,
        valid_to: keepGap ? seg.valid_to : null,
        locked: seg.locked,
      };
    });
    const body: PriceTimelineInput = {
      expected_version: version,
      reason,
      confirm_locked: confirm,
      confirm_history: confirmHistory,
      segments: inputs,
    };
    setPending(true);
    setError(undefined);
    try {
      const result = await pricesApi.saveTimeline(modelId, body, upstreamId);
      client.setQueryData(["price-timeline", modelId, upstreamId ?? "global"], result);
      setSegments(result.segments.map(cloneSegment));
      setVersion(result.version);
      setSelected(
        result.current
          ? result.segments.findIndex((seg) => seg.valid_from === result.current?.valid_from)
          : null,
      );
      setDirty(false);
      setConfirmOpen(false);
      setConfirmLocked(false);
      setHistoryConfirmOpen(false);
      pendingHistory.current = false;
      if (result.version !== version) {
        setNotice("已排队重算");
      }
      window.setTimeout(() => setNotice(undefined), 4000);
      await onSaved();
    } catch (failure) {
      if (failure instanceof ApiError && failure.code === "price_profile_locked") {
        pendingHistory.current = pendingHistory.current || confirmHistory;
        setHistoryConfirmOpen(false);
        setConfirmLocked(true);
        setConfirmOpen(true);
      } else if (failure instanceof ApiError && failure.code === "price_history_immutable") {
        setError(undefined);
        setHistoryConfirmOpen(true);
      } else {
        setError(failure);
      }
    } finally {
      setPending(false);
    }
  }

  const description =
    "每个价格只设置开始位置；结束由下一价格的开始决定，最后一个价格保持开放。默认历史只读；开启“允许改写历史”后可拖动历史开始位置，保存后生成新版本并强制重算该模型的历史网关费用。";
  const content = (
    <>
      <div className="flex flex-col gap-5">
        {query.isPending && <p className="muted">正在读取时间轴…</p>}
        {query.isError && (
          <div className="flex flex-col gap-2">
            <FieldFailure error={query.error} />
            <Button variant="secondary" onClick={() => void query.refetch()}>
              重试
            </Button>
          </div>
        )}
        {!query.isPending && !query.isError && (
          <>
            <TimelineStrip
              segments={segments}
              selected={selected}
              onSelect={setSelected}
              onMove={moveStart}
              onDragState={setDragging}
              onViewportChange={(start, end) => setViewport({ start, end })}
              allowHistory={historyMode}
              now={now}
              windowStart={windowStart}
              windowEnd={windowEnd}
            />
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="secondary" onClick={insertAtNow} disabled={pending || dragging}>
                从现在插入新价格
              </Button>
              <Button variant="secondary" onClick={removeSelected} disabled={pending || !canRemove}>
                移除选中区段
              </Button>
              <Button variant="secondary" onClick={resetViewport} disabled={pending}>
                重置视图
              </Button>
              <div className="flex items-center gap-2 rounded-lg border border-[var(--warning)] px-2 py-1">
                <Switch
                  checked={historyMode}
                  label="允许改写历史"
                  onChange={setHistoryMode}
                  disabled={pending}
                />
                <span className="text-xs">允许改写历史</span>
              </div>
              <StatusBadge tone={query.data?.pricing_gap ? "warning" : "neutral"}>
                {query.data?.pricing_gap
                  ? "当前无生效价格"
                  : `当前版本 v${version} · 计价 v${query.data?.pricing_version ?? "?"}`}
              </StatusBadge>
              {query.data?.next_change && (
                <span className="muted text-xs">
                  下一次变更 {formatHour(query.data.next_change)}
                </span>
              )}
            </div>
            {historyMode && (
              <p className="text-xs text-[var(--warning)]">
                历史编辑已开启：保存会改写已发生区段，并强制重算该模型的网关历史费用。导入历史不参与。
              </p>
            )}
            <div className="grid gap-4 lg:grid-cols-[1fr_1.1fr]">
              <div className="surface-card p-4">
                <h3 className="mb-2 font-medium">区段</h3>
                <div className="flex max-h-72 flex-col gap-2 overflow-auto">
                  {segments.map((seg, index) => {
                    const nextStart =
                      index + 1 < segments.length ? segments[index + 1].valid_from : null;
                    const explicitEnd = seg.valid_to;
                    return (
                      <button
                        type="button"
                        key={seg.uid}
                        className={`rounded-lg border p-2 text-left text-xs ${
                          selected === index ? "border-[var(--accent)]" : "border-[var(--border)]"
                        }`}
                        onClick={() => setSelected(index)}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span>自 {formatHour(seg.valid_from)} 起</span>
                          {isCurrentIndex(segments, index, now) && <StatusBadge>当前</StatusBadge>}
                        </div>
                        <div className="muted text-[11px]">
                          {explicitEnd &&
                          (nextStart === null || (ms(explicitEnd) ?? 0) < (ms(nextStart) ?? 0))
                            ? `结束于 ${formatHour(explicitEnd)}`
                            : nextStart
                              ? `下一价格 ${formatHour(nextStart)}`
                              : "持续开放"}
                        </div>
                        <div className="muted mt-1 flex flex-wrap gap-2">
                          <span>
                            入 <Money value={seg.input_usd_per_mtok} label="输入价格" />
                          </span>
                          <span>
                            出 <Money value={seg.output_usd_per_mtok} label="输出价格" />
                          </span>
                          {seg.price_revision_id && (
                            <code>{seg.price_revision_id.slice(0, 8)}</code>
                          )}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
              <div className="surface-card p-4">
                <h3 className="mb-2 font-medium">选中区段</h3>
                {!selectedSegment ? (
                  <p className="muted text-sm">
                    选择一个区段查看价格；历史区段在未开启“允许改写历史”时只读。
                  </p>
                ) : (
                  <div className="flex flex-col gap-3">
                    <div className="muted flex flex-wrap items-center gap-2 text-xs">
                      <span>
                        {selectedCurrent
                          ? "当前生效"
                          : selectedFuture
                            ? "未来生效"
                            : historyMode
                              ? "历史区段（允许改写）"
                              : "历史区段（只读）"}
                      </span>
                      {selectedSegment.price_revision_id && (
                        <code>{selectedSegment.price_revision_id}</code>
                      )}
                      {selectedSegment.source && (
                        <span>
                          来源{" "}
                          {sourceLabels[selectedSegment.source as keyof typeof sourceLabels] ??
                            selectedSegment.source}
                        </span>
                      )}
                    </div>
                    <Field label="开始" hint="结束位置由下一价格的开始决定">
                      <input
                        className="input rounded-xl"
                        type="datetime-local"
                        step={60}
                        value={localInput(selectedSegment.valid_from)}
                        disabled={pending || !canEditBilling}
                        onChange={(event) =>
                          updateSelected({ valid_from: fromLocalInput(event.target.value) })
                        }
                      />
                    </Field>
                    <div className="grid gap-3 sm:grid-cols-2">
                      {priceFields.map(([key, label]) => (
                        <Field key={key} label={label}>
                          <input
                            className="input rounded-xl"
                            type="number"
                            step="any"
                            min={0}
                            value={billingValue(selectedSegment, key) ?? ""}
                            placeholder="未配置"
                            disabled={pending || !canEditBilling}
                            onChange={(event) =>
                              updateSelected(
                                withBilling(
                                  selectedSegment,
                                  key,
                                  event.target.value === "" ? null : Number(event.target.value),
                                ),
                              )
                            }
                          />
                        </Field>
                      ))}
                    </div>
                    <div className="flex items-center justify-between gap-3">
                      <span>锁定整个价格档案（所有区段）</span>
                      <Switch
                        checked={segments.every((seg) => seg.locked)}
                        label="锁定整个价格档案（所有区段）"
                        onChange={(next) => {
                          setSegments(segments.map((seg) => ({ ...seg, locked: next })));
                          setDirty(true);
                        }}
                        disabled={pending || (!canEditBilling && !selectedCurrent)}
                      />
                    </div>
                    {!canEditBilling && selectedCurrent && (
                      <p className="muted text-xs">
                        当前区段的历史部分不可改写。使用“从现在插入新价格”创建新区段，再编辑新区段。
                      </p>
                    )}
                  </div>
                )}
              </div>
            </div>
            <div className="flex flex-col gap-3">
              <Field label="发布说明">
                <input
                  className="input rounded-xl"
                  value={reason}
                  maxLength={200}
                  onChange={(event) => setReason(event.target.value)}
                />
              </Field>
              <FieldFailure error={error} />
              {notice && <p className="text-xs text-[var(--success)]">{notice}</p>}
              <ActionGroup>
                <Button
                  className="rounded-xl"
                  type="button"
                  disabled={pending || !dirty || segments.length === 0}
                  onClick={() => {
                    if (historyMode) setHistoryConfirmOpen(true);
                    else void save(false, false);
                  }}
                >
                  {pending ? "保存中…" : "发布时间轴"}
                </Button>
                <Button
                  variant="secondary"
                  onClick={() => {
                    if (dirty) setReloadConfirmOpen(true);
                    else void reloadTimeline();
                  }}
                  disabled={pending}
                >
                  重新加载
                </Button>
                <RecalcModelButton modelId={modelId} disabled={pending || dirty} />
              </ActionGroup>
            </div>
          </>
        )}
      </div>
      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={(open) => {
          if (!pending) {
            setConfirmOpen(open);
            if (!open) {
              setConfirmLocked(false);
              pendingHistory.current = false;
            }
          }
        }}
        title="修改已锁定的价格区段？"
        description={`${affectedRange} 确认后会按当前时间轴保存；仅修改锁定状态时不会创建价格修订或重算。`}
        pending={pending}
        error={errorMessage(error)}
        confirmLabel={confirmLocked ? "确认修改锁定价格" : "确认"}
        onConfirm={() => {
          if (confirmLocked) void save(true, pendingHistory.current);
        }}
      />
      <ConfirmDialog
        open={historyConfirmOpen}
        onOpenChange={(open) => {
          if (!pending) {
            setHistoryConfirmOpen(open);
            setError(undefined);
            if (!open) pendingHistory.current = false;
          }
        }}
        title="改写历史价格？"
        description={`${affectedRange} 保存后会改写已发生区段并强制重算该模型来自网关的完整历史费用；导入历史不参与本地重算。`}
        pending={pending}
        error={errorMessage(error)}
        confirmLabel="确认改写历史"
        onConfirm={() => void save(confirmLocked, true)}
      />
      <ConfirmDialog
        open={reloadConfirmOpen}
        onOpenChange={(open) => {
          if (!pending) setReloadConfirmOpen(open);
        }}
        title="重新加载并放弃未发布草稿？"
        description="当前时间轴有未发布的区段修改；重新加载会丢弃这些修改并恢复服务端版本。"
        pending={pending}
        confirmLabel="放弃修改并重新加载"
        onConfirm={() => {
          setReloadConfirmOpen(false);
          void reloadTimeline();
        }}
      />
    </>
  );
  if (inline) {
    return (
      <section className="surface-card p-5">
        <div className="panel-heading">
          <div>
            <h2>价格时间轴</h2>
            <p className="muted">{description}</p>
          </div>
        </div>
        {content}
      </section>
    );
  }
  return (
    <Editor
      title={title}
      description={description}
      drawer
      dirty={dirty}
      pending={pending}
      onClose={onClose ?? (() => {})}
    >
      {content}
    </Editor>
  );
}

function RecalcModelButton({ modelId, disabled }: { modelId: string; disabled: boolean }) {
  const client = useQueryClient();
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | undefined>();
  return (
    <div className="flex items-center gap-2">
      <Button
        variant="secondary"
        disabled={disabled || pending}
        onClick={() => {
          if (pending) return;
          setPending(true);
          setMessage(undefined);
          void pricesApi
            .recalc({ models: [modelId] })
            .then(async (batch) => {
              setMessage(`已排队重算 ${batch.id.slice(0, 8)}`);
              await client.invalidateQueries({ queryKey: queryKeys.recalcBatches });
            })
            .catch((failure: unknown) => setMessage(errorMessage(failure)))
            .finally(() => setPending(false));
        }}
      >
        {pending ? "排队中…" : "重算该模型历史"}
      </Button>
      {message && <span className="muted text-xs">{message}</span>}
    </div>
  );
}
