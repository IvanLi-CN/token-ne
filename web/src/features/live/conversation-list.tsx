import { useWindowVirtualizer } from "@tanstack/react-virtual";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { LiveConversation } from "./contract";
import { ConversationCard } from "./panels-performance";

/**
 * Working-set grid columns. The upstream dashboard used 1/2/3/4 columns at
 * xl/2xl/1660, but this card carries longer keys, models, costs and affinity
 * chips; each card needs at least ~460px so those readouts stay fully visible.
 * Thresholds are container widths (about 114px below viewport width).
 */
// Match the preview grid's repeat(auto-fill, minmax(460px, 1fr)) with a 16px
// gap: n columns need n * 460 + (n - 1) * 16 px. The shell caps content near
// 1596px, so 4 columns stays unreachable until that cap grows.
const COLUMN_BREAKPOINTS = [
  { minWidth: 1888, columns: 4 },
  { minWidth: 1412, columns: 3 },
  { minWidth: 936, columns: 2 },
] as const;

interface ConversationRow {
  key: string;
  items: LiveConversation[];
}

function columnCount(width: number) {
  for (const { minWidth, columns } of COLUMN_BREAKPOINTS) {
    if (width >= minWidth) return columns;
  }
  return 1;
}

/**
 * Page-scroll virtualization for the working set. Rows keep the 1/2/3/4-card
 * responsive contract while offscreen cards stay unmounted; new head rows are
 * compensated so a live insert never pulls the reader back to the top.
 */
export function ConversationList({
  conversations,
  hasMore,
  capped = false,
  limit,
  onLoadMore,
  detailSearch = "",
}: {
  conversations: LiveConversation[];
  hasMore: boolean;
  capped?: boolean;
  limit: number;
  onLoadMore: () => void;
  detailSearch?: string;
}) {
  const hostRef = useRef<HTMLUListElement | null>(null);
  const [width, setWidth] = useState(0);
  const [scrollMargin, setScrollMargin] = useState(0);
  const anchorRef = useRef<{ key: string; start: number } | null>(null);
  const headKeyRef = useRef<string | null>(null);
  const loadingRef = useRef(false);

  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const update = () => {
      const element = hostRef.current;
      if (!element) return;
      setWidth(element.clientWidth);
      setScrollMargin(Math.round(element.getBoundingClientRect().top + window.scrollY));
    };
    update();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    observer?.observe(host);
    const bodyObserver = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    bodyObserver?.observe(document.body);
    window.addEventListener("resize", update);
    return () => {
      observer?.disconnect();
      bodyObserver?.disconnect();
      window.removeEventListener("resize", update);
    };
  }, []);

  const columns = columnCount(width);
  const rows = useMemo(() => {
    const out: ConversationRow[] = [];
    for (let index = 0; index < conversations.length; index += columns) {
      const items = conversations.slice(index, index + columns);
      out.push({ key: items.map((conversation) => conversation.key).join("|"), items });
    }
    return out;
  }, [columns, conversations]);

  const virtualizer = useWindowVirtualizer({
    count: rows.length,
    estimateSize: () => 280,
    overscan: 3,
    scrollMargin,
    getItemKey: (index) => rows[index]?.key ?? index,
  });
  const virtualItems = virtualizer.getVirtualItems();
  const firstVirtual = virtualItems[0];
  const firstKey = firstVirtual ? rows[firstVirtual.index]?.key : undefined;
  const firstStart = firstVirtual?.start ?? 0;
  const lastIndex = virtualItems[virtualItems.length - 1]?.index ?? 0;

  useEffect(() => {
    if (firstKey) anchorRef.current = { key: firstKey, start: firstStart };
  }, [firstKey, firstStart]);

  useLayoutEffect(() => {
    const headKey = rows[0]?.key ?? null;
    const previousHead = headKeyRef.current;
    headKeyRef.current = headKey;
    const anchor = anchorRef.current;
    if (previousHead === null || previousHead === headKey || !anchor) return;
    const index = rows.findIndex((row) => row.key === anchor.key);
    if (index < 0) return;
    const offset = virtualizer.getOffsetForIndex(index, "start");
    const nextStart = offset?.[0] ?? anchor.start;
    const delta = nextStart - anchor.start;
    if (delta !== 0 && window.scrollY > scrollMargin) window.scrollBy(0, delta);
  }, [rows, scrollMargin, virtualizer]);

  useEffect(() => {
    if (limit < 100) loadingRef.current = false;
  }, [limit]);

  useEffect(() => {
    if (!hasMore || limit >= 100 || loadingRef.current) return;
    if (rows.length > 0 && lastIndex >= rows.length - 2) {
      loadingRef.current = true;
      onLoadMore();
    }
  }, [hasMore, lastIndex, limit, onLoadMore, rows.length]);

  return (
    <div className="space-y-3">
      <ul
        ref={hostRef}
        className="live-conversation-virtual"
        style={{ height: virtualizer.getTotalSize() }}
      >
        {virtualItems.map((item) => {
          const row = rows[item.index];
          if (!row) return null;
          return (
            <li
              key={item.key}
              aria-setsize={rows.length}
              aria-posinset={item.index + 1}
              data-index={item.index}
              ref={virtualizer.measureElement}
              className="live-conversation-row"
              style={{
                transform: `translateY(${item.start - scrollMargin}px)`,
                gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
              }}
            >
              {row.items.map((conversation) => (
                <ConversationCard
                  key={conversation.key}
                  conversation={conversation}
                  detailSearch={detailSearch}
                />
              ))}
            </li>
          );
        })}
      </ul>
      <p className="muted text-xs" role="status">
        {conversations.length} 条 · 上限 100
        {hasMore ? " · 向下滚动继续加载" : capped ? " · 已达到 100 条上限" : " · 已加载全部"}
      </p>
    </div>
  );
}
