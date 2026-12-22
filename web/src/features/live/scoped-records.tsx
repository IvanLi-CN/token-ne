import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { type Column, DataTable } from "../../components/data-table";
import { Alert, Button, StatusBadge } from "../../components/primitives";
import { SegmentedSwitch } from "../../components/segmented";
import { displayMs, displayNumber, displayTime } from "../overview/usage";
import { useLive, useLiveTopic } from "./context";
import type { ActiveRecord, LiveRecord } from "./contract";
import { InflightRecordDrawer } from "./inflight-drawer";
import { LiveRecordDrawer, liveRecordColumns } from "./panels-records";
import {
  activeElapsedMs,
  activeRow,
  activeStartedAtMs,
  recordReceivedAtIso,
  recordReceivedAtMs,
  type StreamRow,
  terminalRow,
} from "./records-stream";
import { CachedSnapshotNote, LiveSection } from "./ui";
import { inflightStatus, type UnknownTracker, useUnknownSince } from "./use-unknown-since";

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

/** The server's `occurred_at DESC, event_id DESC` order, applied to history. */
function compareRecords(left: LiveRecord, right: LiveRecord): number {
  const leftAt = Date.parse(left.occurred_at);
  const rightAt = Date.parse(right.occurred_at);
  if (Number.isFinite(leftAt) && Number.isFinite(rightAt) && leftAt !== rightAt)
    return rightAt - leftAt;
  const byTime = right.occurred_at.localeCompare(left.occurred_at);
  return byTime !== 0 ? byTime : right.event_id.localeCompare(left.event_id);
}

function rowStart(row: StreamRow): number {
  return row.kind === "inflight" ? activeStartedAtMs(row.record) : recordReceivedAtMs(row.record);
}

function scopedInflightCell(
  key: string,
  record: ActiveRecord,
  tracker: UnknownTracker,
  onOpen: (row: StreamRow, element: HTMLButtonElement) => void,
): ReactNode {
  switch (key) {
    case "time":
      return record.started_at ? (
        <time dateTime={record.started_at} className="tabular-nums" title="收到时间">
          {displayTime(record.started_at)}
        </time>
      ) : (
        "—"
      );
    case "model":
      return record.requested_model ?? "—";
    case "resolved":
      return record.resolved_model ?? "—";
    case "upstream":
      return record.upstream_id ?? "—";
    case "upstream_model":
      return record.upstream_model ?? "—";
    case "status":
      return (
        <StatusBadge tone={record.unknown ? "warning" : "neutral"}>
          {inflightStatus(record, tracker).label}
        </StatusBadge>
      );
    case "key":
      return record.downstream_key_id ?? "—";
    case "source":
      return "gateway";
    case "attempts":
      return displayNumber(record.attempt_count);
    case "ttft":
      return displayMs(record.ttft_ms);
    case "duration":
      return record.unknown ? "—" : displayMs(activeElapsedMs(record, tracker.now));
    case "tokens":
    case "cost":
      return "—";
    case "detail":
      return (
        <Button
          variant="secondary"
          aria-label={`查看在途请求 ${record.request_id}`}
          onClick={(event) =>
            onOpen(
              {
                kind: "inflight",
                key: `inflight:${record.request_id}`,
                identity: record.request_id,
                record,
              },
              event.currentTarget,
            )
          }
        >
          查看
        </Button>
      );
    default:
      return "—";
  }
}

/**
 * Scoped call records: the first history page, a locally matched live terminal
 * tail and the matching in-flight rows (REQ-LIVE-027, REQ-LIVE-028,
 * REQ-LIVE-033). In-flight rows never consume the terminal cap and the merged
 * order is call start time descending.
 */
export function ScopedRecords({
  id,
  limit,
  onLimit,
  matches,
  matchesActive,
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
  matchesActive?: (record: ActiveRecord) => boolean;
  loadHistory: HistoryLoader;
  title: string;
  description: ReactNode;
  emptyTitle: string;
  emptyDescription: string;
}) {
  const state = useLive();
  const tail = useLiveTopic("live.records");
  const activeTopic = useLiveTopic("live.active");
  const activeRecords = useMemo(
    () => activeTopic.payload?.records ?? [],
    [activeTopic.payload?.records],
  );
  const [selected, setSelected] = useState<StreamRow | null>(null);
  const selectedFallback = useMemo(
    () => (selected?.kind === "inflight" ? [{ ...selected.record, unknown: true }] : []),
    [selected],
  );
  const tracker = useUnknownSince(activeRecords, selectedFallback);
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
  const terminalRows = useMemo(() => {
    const seen = new Set<string>();
    const merged: LiveRecord[] = [];
    for (const record of [...tailRows, ...historyRows]) {
      if (seen.has(record.event_id)) continue;
      seen.add(record.event_id);
      merged.push(record);
    }
    return merged.sort(compareRecords);
  }, [tailRows, historyRows]);
  const rows = useMemo<StreamRow[]>(() => {
    const terminalIdentities = new Set(
      terminalRows.map((record) => record.request_id || record.event_id),
    );
    const inflight = activeRecords
      .filter((record) => (matchesActive ? matchesActive(record) : false))
      .filter((record) => !terminalIdentities.has(record.request_id))
      .map(activeRow);
    const terminal = terminalRows.map(terminalRow);
    return [...inflight, ...terminal].sort((left, right) => {
      const byTime = rowStart(right) - rowStart(left);
      return byTime !== 0 ? byTime : left.identity.localeCompare(right.identity);
    });
  }, [activeRecords, matchesActive, terminalRows]);

  const inflightShown = rows.filter((row) => row.kind === "inflight" && !row.record.unknown).length;

  const scrollHostRef = useRef<HTMLDivElement | null>(null);
  const headRef = useRef<{ key: string; identity: string } | null>(null);
  useLayoutEffect(() => {
    const head = rows[0] ? { key: rows[0].key, identity: rows[0].identity } : null;
    const previous = headRef.current;
    headRef.current = head;
    if (previous === null || head === null || previous.key === head.key) return;
    const host = scrollHostRef.current?.querySelector<HTMLElement>(".table-virtual-scroll");
    if (!host || host.scrollTop <= 0) return;
    const index = rows.findIndex((row) => row.identity === previous.identity);
    if (index > 0) host.scrollTop += index * RECORD_ROW_HEIGHT;
  }, [rows]);

  const terminalColumns = useMemo(
    () =>
      liveRecordColumns((record, element) => {
        if (element) trigger.current = element;
        setSelected(terminalRow(record));
      }),
    [],
  );
  const columns = useMemo<Column<StreamRow>[]>(
    () =>
      terminalColumns.map((column) => ({
        ...column,
        cell: (row) => {
          if (row.kind === "inflight") {
            return scopedInflightCell(column.key, row.record, tracker, (next, element) => {
              trigger.current = element;
              setSelected(next);
            });
          }
          if (column.key === "time") {
            const received = recordReceivedAtIso(row.record);
            return (
              <time dateTime={received} className="tabular-nums" title="收到时间">
                {displayTime(received)}
              </time>
            );
          }
          return column.cell(row.record);
        },
      })),
    [terminalColumns, tracker],
  );

  const restoreFocus = () => {
    const target = trigger.current;
    if (target?.isConnected) {
      target.focus();
      return;
    }
    let replacement: HTMLButtonElement | null = null;
    // An in-flight row that became terminal changes its row key and DOM. When
    // the drawer opens that terminal detail, restore focus to the replacement
    // trigger instead of dropping it on the table host.
    if (selected?.kind === "terminal") {
      const replacement = scrollHostRef.current?.querySelector<HTMLButtonElement>(
      );
      if (replacement) {
        trigger.current = replacement;
        replacement.focus();
      }
      replacement =
        scrollHostRef.current?.querySelector<HTMLButtonElement>(
          `button[aria-label="查看实时记录 ${selected.record.event_id}"]`,
        ) ?? null;
    } else if (selected?.kind === "inflight") {
      const terminal = terminalRows.find(
        (record) => record.request_id === selected.record.request_id,
      );
      if (!terminal) return;
      const replacement = scrollHostRef.current?.querySelector<HTMLButtonElement>(
        `button[aria-label="查看实时记录 ${terminal.event_id}"]`,
      );
      if (replacement) {
        trigger.current = replacement;
        replacement.focus();
        replacement =
          scrollHostRef.current?.querySelector<HTMLButtonElement>(
            `button[aria-label="查看实时记录 ${terminal.event_id}"]`,
          ) ?? null;
      }
    }
    if (replacement) {
      trigger.current = replacement;
      replacement.focus();
      return;
    }
    scrollHostRef.current?.focus();
  };
  const openTerminalForRequest = (record: LiveRecord) => {
    setSelected(terminalRow(record));
  };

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
              历史 {historyRows.length} · 尾部 {tailRows.length} · 在途 {inflightShown}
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
          {error ? (
            <Alert title="历史记录读取失败">
              <p>{error}</p>
              <Button variant="secondary" onClick={() => loadPage(nextCursor)}>
                重试
              </Button>
            </Alert>
          ) : null}
          {tailTruncated ? (
            <p className="live-cached-note" role="status">
              实时尾部只保留最近 {LIVE_TAIL_CAP} 条终态事件，可能不完整；更早的调用以历史记录为准。
            </p>
          ) : null}
          <div ref={scrollHostRef} tabIndex={-1}>
            <DataTable
              caption={title}
              captionHidden
              columns={columns}
              rows={rows}
              rowKey={(row) => row.key}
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
            排序按调用开始时间倒序；在途行不占终态上限。历史按本页地址过滤，实时尾部按本地 key
            匹配后与历史按 event_id 去重：同一 request_id 下的多个事件都会保留。
          </p>
        </div>
      </LiveSection>
      {selected?.kind === "terminal" ? (
        <LiveRecordDrawer
          record={selected.record}
          onClose={() => setSelected(null)}
          onRestoreFocus={restoreFocus}
        />
      ) : selected?.kind === "inflight" ? (
        <InflightRecordDrawer
          requestId={selected.record.request_id}
          fallback={selected.record}
          tracker={tracker}
          onClose={() => setSelected(null)}
          onRestoreFocus={restoreFocus}
          onOpenTerminal={(record) => openTerminalForRequest(record)}
        />
      ) : null}
    </>
  );
}
