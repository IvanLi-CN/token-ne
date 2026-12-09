import { type PointerEvent as ReactPointerEvent, useEffect, useRef } from "react";
import { Money } from "../../components/price";
import { Tooltip } from "../../components/tooltip";
import { formatHour } from "../../lib/format";
import {
  DAY,
  type DraftSegment,
  isCurrentIndex,
  MAX_VIEW,
  MIN,
  MIN_VIEW,
  ms,
  overlapsWindowIndex,
  segmentEnd,
} from "./timeline-model";

export function TimelineStrip({
  segments,
  selected,
  onSelect,
  onMove,
  onDragState,
  onViewportChange,
  allowHistory,
  readOnly = false,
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
  /** Preview only: segment starts cannot be dragged. */
  readOnly?: boolean;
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
    if (readOnly) return;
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
        aria-hidden="true"
      />
      {visible.map(({ seg, index }) => {
        const blockStart = Math.max(ms(seg.valid_from) ?? windowStart, windowStart);
        const blockEnd = Math.min(segmentEnd(segments, index, windowEnd), windowEnd);
        const left = pct(blockStart);
        const width = Math.max(0.4, pct(blockEnd) - left);
        const current = isCurrentIndex(segments, index, now);
        return (
          <Tooltip
            key={seg.uid}
            content={`自 ${formatHour(seg.valid_from)} 起${allowHistory || blockStart >= editableFrom ? "" : "（历史，只读）"}`}
            side="top"
          >
            <button
              type="button"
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
          </Tooltip>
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
        {readOnly ? "只读预览。" : allowHistory ? "历史编辑已开启。" : ""}
      </div>
    </section>
  );
}
