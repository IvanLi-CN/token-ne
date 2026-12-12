import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { DataTable } from "../../components/data-table";
import { Alert, Button, StatusBadge } from "../../components/primitives";
import { SegmentedSwitch } from "../../components/segmented";
import { useLive, useLiveTopic } from "./context";
import type { LiveRecord } from "./contract";
import { LiveRecordDrawer, liveRecordColumns } from "./panels-records";
import { CachedSnapshotNote, LiveSection } from "./ui";

/** Hard cap of the local live tail, matching the largest `live.records` window. */
export const LIVE_TAIL_CAP = 100;
/** First screen of a scoped history (REQ-LIVE-027, REQ-LIVE-028). */
export const HISTORY_PAGE_SIZE = 50;
/** Virtualized row height of `DataTable`; also the live-insert scroll unit. */
const RECORD_ROW_HEIGHT = 52;

interface HistoryPage {
  records: LiveRecord[];
  next_cursor: string | null;
}

/** One scoped history page; the cursor stays opaque to the list. */
type HistoryLoader = (
  cursor: string | null,
  signal: AbortSignal,
  limit: number,
) => Promise<HistoryPage>;

/** The server's `occurred_at DESC, event_id DESC` order, applied to the merge. */
function compareRecords(left: LiveRecord, right: LiveRecord): number {
  // RFC3339Nano omits a zero fraction, so `…:00Z` compares greater than
  // `…:00.5Z` lexicographically; the instant decides first and the raw string
  // only breaks a tie the parse cannot (two spellings of one instant).
  const leftAt = Date.parse(left.occurred_at);
  const rightAt = Date.parse(right.occurred_at);
  if (Number.isFinite(leftAt) && Number.isFinite(rightAt) && leftAt !== rightAt)
    return rightAt - leftAt;
  const byTime = right.occurred_at.localeCompare(left.occurred_at);
  return byTime !== 0 ? byTime : right.event_id.localeCompare(left.event_id);
}

/**
 * Scoped call records: the first history page plus a locally matched live tail
 * (REQ-LIVE-027, REQ-LIVE-028). History pages come straight from the address
 * the caller was opened with — the conversation key or the upstream filter —
 * and the tail is reconciled with them by `event_id` so an event that is both
 * stored and in flight appears once; one `request_id` may carry several events
 * and none of them is dropped over the shared id (REQ-LIVE-027).
 */
export function ScopedRecords({
  id,
  limit,
  onLimit,
  matches,
  loadHistory,
  title,
  description,
  emptyTitle,
  emptyDescription,
}: {
  id: string;
  limit: 20 | 50 | 100;
  onLimit: (next: 20 | 50 | 100) => void;
  matches: (record: LiveRecord) => boolean;
  loadHistory: HistoryLoader;
  title: string;
  description: ReactNode;
  emptyTitle: string;
  emptyDescription: string;
}) {
  const state = useLive();
  const tail = useLiveTopic("live.records");
  const [selected, setSelected] = useState<LiveRecord | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const [pages, setPages] = useState<HistoryPage[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadedOnce, setLoadedOnce] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const loaderRef = useRef(loadHistory);
  loaderRef.current = loadHistory;
  const abortRef = useRef<AbortController | null>(null);

  const loadPage = useCallback((cursor: string | null) => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setError(null);
    loaderRef
      .current(cursor, controller.signal, HISTORY_PAGE_SIZE)
      .then((page) => {
        if (controller.signal.aborted) return;
        setPages((current) => (cursor === null ? [page] : [...current, page]));
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        setError(cause instanceof Error ? cause.message : "历史记录读取失败。");
      })
      .finally(() => {
        if (controller.signal.aborted) return;
        setLoading(false);
        setLoadedOnce(true);
      });
  }, []);

  useEffect(() => {
    loadPage(null);
    return () => abortRef.current?.abort();
  }, [loadPage]);

  const nextCursor = pages.length > 0 ? pages[pages.length - 1].next_cursor : null;
  const rawTail = tail.payload?.records ?? [];
  // A full window means older terminal events were dropped: the tail is a
  // sample, not the whole scope, and must say so.
  const tailTruncated = rawTail.length >= LIVE_TAIL_CAP;
  const tailRows = useMemo(() => {
    const seen = new Set<string>();
    const rows: LiveRecord[] = [];
    for (const record of rawTail) {
      if (!matches(record) || seen.has(record.event_id)) continue;
      seen.add(record.event_id);
      rows.push(record);
      if (rows.length === LIVE_TAIL_CAP) break;
    }
    return rows;
  }, [rawTail, matches]);
  const historyRows = useMemo(() => pages.flatMap((page) => page.records), [pages]);
  const rows = useMemo(() => {
    const seen = new Set<string>();
    const merged: LiveRecord[] = [];
    // The tail wins a duplicate: it is the same event with fresher fields.
    for (const record of [...tailRows, ...historyRows]) {
      if (seen.has(record.event_id)) continue;
      seen.add(record.event_id);
      merged.push(record);
    }
    return merged.sort(compareRecords);
  }, [tailRows, historyRows]);

  const scrollHostRef = useRef<HTMLDivElement | null>(null);
  const headRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    const head = rows[0]?.event_id ?? null;
    const previous = headRef.current;
    headRef.current = head;
    if (previous === null || previous === head) return;
    const host = scrollHostRef.current?.querySelector<HTMLElement>(".table-virtual-scroll");
    if (!host || host.scrollTop <= 0) return;
    // Compensate the insert so a live record never yanks a reading user back
    // to the top of the list (REQ-LIVE-030).
    const index = rows.findIndex((row) => row.event_id === previous);
    if (index > 0) host.scrollTop += index * RECORD_ROW_HEIGHT;
  }, [rows]);

  const columns = useMemo(
    () =>
      liveRecordColumns((row, element) => {
        trigger.current = element;
        setSelected(row);
      }),
    [],
  );

  return (
    <>
      <LiveSection
        id={id}
        title={title}
        description={description}
        controls={
          <div className="flex flex-wrap items-center gap-2">
            <SegmentedSwitch label="实时尾部条数" className="segmented-switch">
              {([20, 50, 100] as const).map((value) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={limit === value}
                  onClick={() => onLimit(value)}
                >
                  {value}
                </button>
              ))}
            </SegmentedSwitch>
            <StatusBadge tone="neutral">
              历史 {historyRows.length} · 尾部 {tailRows.length}
            </StatusBadge>
            <CachedSnapshotNote view={tail} state={state} />
          </div>
        }
      >
        <div className="space-y-3">
          {tail.unavailable ? (
            <Alert title="实时尾部暂不可用" tone="warning">
              <p>{tail.unavailable.message}</p>
              <Button variant="secondary" onClick={tail.reconnect}>
                重试实时尾部
              </Button>
            </Alert>
          ) : null}
          {tailTruncated ? (
            <p className="live-cached-note" role="status">
              实时尾部只保留最近 {LIVE_TAIL_CAP} 条终态事件，可能不完整；更早的调用以历史记录为准。
            </p>
          ) : null}
          {error ? (
            <Alert title="历史记录读取失败">
              <p>{error}</p>
              <Button variant="secondary" onClick={() => loadPage(nextCursor)}>
                重试
              </Button>
            </Alert>
          ) : null}
          <div ref={scrollHostRef}>
            <DataTable
              caption={title}
              captionHidden
              columns={columns}
              rows={rows}
              rowKey={(row) => row.event_id}
              loading={loading && !loadedOnce}
              emptyTitle={emptyTitle}
              emptyDescription={emptyDescription}
              stickyLastColumn
              virtualization={{ rowHeight: RECORD_ROW_HEIGHT }}
              rowAttrs={(row) => ({
                onClick: () => setSelected(row),
                style: { cursor: "pointer" },
              })}
            />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="secondary"
              disabled={!nextCursor || loading}
              onClick={() => {
                if (nextCursor) loadPage(nextCursor);
              }}
            >
              加载更早
            </Button>
            <span className="muted text-xs">
              {rows.length} 条 · 首屏 {HISTORY_PAGE_SIZE} 条 ·{" "}
              {nextCursor ? "向下游标继续加载" : "已到最早"}
            </span>
          </div>
          <p className="muted text-xs">
            排序 occurred_at DESC, event_id DESC；历史按本页地址过滤，实时尾部按本地 key
            匹配后与历史按 event_id 去重：同一 request_id 下的多个事件都会保留。
          </p>
        </div>
      </LiveSection>
      {selected ? (
        <LiveRecordDrawer
          record={selected}
          onClose={() => setSelected(null)}
          onRestoreFocus={() => trigger.current?.focus()}
        />
      ) : null}
    </>
  );
}
