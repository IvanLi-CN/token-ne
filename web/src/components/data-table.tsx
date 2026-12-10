// biome-ignore-all lint/a11y/noNoninteractiveTabindex: wide tables are keyboard-scrollable.
import { useVirtualizer, useWindowVirtualizer } from "@tanstack/react-virtual";
import {
  type ComponentPropsWithoutRef,
  Fragment,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Button, EmptyState, ErrorState } from "./primitives";

export interface Column<T> {
  key: string;
  header: ReactNode;
  cell: (row: T) => ReactNode;
  width?: string;
  minWidth?: string;
}

const skeletonRows = ["sk-1", "sk-2", "sk-3", "sk-4", "sk-5"] as const;
const virtualFallbackRows = 20;
/** A grown column keeps its width this long before it may shrink again. */
const COLUMN_SHRINK_DELAY_MS = 1_500;
const COLUMN_WIDTH_EPSILON = 1;
const COLUMN_WIDTH_BUFFER = 4;

/** Rendered width of a cell's contents plus its padding/border chrome. */
function cellContentWidth(cell: HTMLElement, chrome: number): number {
  const range = document.createRange();
  range.selectNodeContents(cell);
  return range.getBoundingClientRect().width + chrome;
}

interface StableColumnSpec {
  key: string;
  width?: string;
  minWidth?: string;
}

interface StableColumnMeasurement {
  widths: Record<string, number>;
  changed: boolean;
  /** Columns whose width decreased in this measurement. */
  shrinking: Set<string>;
  /** Earliest pending shrink, or null when no column is waiting to shrink. */
  nextShrinkAt: number | null;
}

function measureStableColumns(
  table: HTMLTableElement,
  columns: readonly StableColumnSpec[],
  hasSelection: boolean,
  current: Record<string, number>,
  shrinkAt: Map<string, number>,
  now: number,
): StableColumnMeasurement {
  const headerCells = [...table.querySelectorAll<HTMLTableCellElement>("thead th")];
  if (headerCells.length === 0) {
    return { widths: current, changed: false, shrinking: new Set(), nextShrinkAt: null };
  }
  const dataRows = [...table.querySelectorAll<HTMLTableRowElement>("tbody tr[data-row-index]")];
  const keys = [...(hasSelection ? ["__select"] : []), ...columns.map((column) => column.key)];
  const style = window.getComputedStyle(headerCells[0]);
  const chrome =
    (Number.parseFloat(style.paddingLeft) || 0) +
    (Number.parseFloat(style.paddingRight) || 0) +
    (Number.parseFloat(style.borderLeftWidth) || 0) +
    (Number.parseFloat(style.borderRightWidth) || 0) +
    COLUMN_WIDTH_BUFFER;
  const widths: Record<string, number> = {};
  const floors = new Map<string, number>();
  const shrinking = new Set<string>();
  let changed = false;
  for (let index = 0; index < headerCells.length; index += 1) {
    const key = keys[index];
    if (!key) continue;
    const column = hasSelection ? columns[index - 1] : columns[index];
    if (column?.width) continue;
    const floor = Number.parseFloat(column?.minWidth ?? "") || 0;
    floors.set(key, floor);
    let needed = cellContentWidth(headerCells[index], chrome);
    for (const row of dataRows) {
      const cell = row.querySelectorAll<HTMLTableCellElement>("td")[index];
      if (cell) needed = Math.max(needed, cellContentWidth(cell, chrome));
    }
    needed = Math.max(Math.ceil(needed), floor);
    if (needed <= COLUMN_WIDTH_BUFFER) continue;
    const previous = current[key] ?? 0;
    const previousShrinkAt = shrinkAt.get(key) ?? 0;
    if (previous === 0 || needed > previous + COLUMN_WIDTH_EPSILON) {
      widths[key] = needed;
      shrinkAt.set(key, now + COLUMN_SHRINK_DELAY_MS);
      if (previous !== needed) changed = true;
    } else if (needed < previous - COLUMN_WIDTH_EPSILON && now >= previousShrinkAt) {
      widths[key] = needed;
      shrinking.add(key);
      shrinkAt.set(key, now + COLUMN_SHRINK_DELAY_MS);
      changed = true;
    } else {
      widths[key] = previous;
    }
  }
  // A few pixels of rounding can push the fixed columns past the scroll
  // container, and the sticky last column would then cover the column before
  // it. Shrink the whole set by that tiny overflow; a genuinely wider table
  // still overflows and scrolls.
  // Fixed-width columns are skipped by the measurement above but still take
  // space; include them in the overflow check.
  const fixedTotal = columns.reduce(
    (sum, column) => sum + (Number.parseFloat(column.width ?? "") || 0),
    0,
  );
  const total = Object.values(widths).reduce((sum, width) => sum + width, 0) + fixedTotal;
  const host = table.closest<HTMLElement>(".table-scroll");
  const available = host?.clientWidth ?? 0;
  if (available > 0 && total > available && total - available <= 8) {
    const scale = available / total;
    for (const [key, width] of Object.entries(widths)) {
      const scaled = Math.max(floors.get(key) ?? 0, COLUMN_WIDTH_BUFFER, Math.floor(width * scale));
      if (scaled !== width) {
        widths[key] = scaled;
        changed = true;
      }
    }
  }
  const pending = [...shrinkAt.values()].filter((at) => at > now);
  return {
    widths,
    changed,
    shrinking,
    nextShrinkAt: pending.length > 0 ? Math.min(...pending) : null,
  };
}

interface StableColumnWidths {
  widths: Record<string, number>;
  shrinking: ReadonlySet<string>;
}

function useStableColumnWidths(
  tableRef: RefObject<HTMLTableElement | null>,
  columns: readonly StableColumnSpec[],
  rows: readonly unknown[],
  hasSelection: boolean,
  enabled: boolean,
  rangeKey: string,
): StableColumnWidths {
  const [columnWidths, setColumnWidths] = useState<StableColumnWidths>({
    widths: {},
    shrinking: new Set(),
  });
  const widthsRef = useRef<Record<string, number>>({});
  const shrinkAtRef = useRef(new Map<string, number>());
  const shrinkTimerRef = useRef<number | null>(null);
  const [measureVersion, setMeasureVersion] = useState(0);
  // Callers recreate the columns array on every render; only its keys and
  // fixed widths affect measurement, so key the effect on that signature.
  const columnsKey = columns
    .map((column) => `${column.key}:${column.width ?? ""}:${column.minWidth ?? ""}`)
    .join("|");

  // biome-ignore lint/correctness/useExhaustiveDependencies: rows, rangeKey and measureVersion are re-measure triggers; the effect reads the rendered DOM.
  useLayoutEffect(() => {
    if (!enabled) return;
    const table = tableRef.current;
    if (!table || table.getBoundingClientRect().width === 0) return;
    const now = Date.now();
    const measurement = measureStableColumns(
      table,
      columns,
      hasSelection,
      widthsRef.current,
      shrinkAtRef.current,
      now,
    );
    if (shrinkTimerRef.current !== null) window.clearTimeout(shrinkTimerRef.current);
    if (measurement.nextShrinkAt !== null) {
      shrinkTimerRef.current = window.setTimeout(
        () => setMeasureVersion((value) => value + 1),
        measurement.nextShrinkAt - now + 20,
      );
    }
    if (measurement.changed) {
      widthsRef.current = measurement.widths;
      setColumnWidths({ widths: measurement.widths, shrinking: measurement.shrinking });
    }
  }, [columnsKey, enabled, hasSelection, measureVersion, rangeKey, rows]);

  useEffect(
    () => () => {
      if (shrinkTimerRef.current !== null) window.clearTimeout(shrinkTimerRef.current);
    },
    [],
  );

  return columnWidths;
}

function TableSkeleton({
  caption,
  columns,
  extraColumns = 0,
}: {
  caption: string;
  columns: readonly { key: string }[];
  extraColumns?: number;
}) {
  return (
    <section className="table-scroll table-scroll-card" aria-label={caption} aria-busy="true">
      <table>
        <caption className="visually-hidden">{`正在加载${caption}`}</caption>
        <thead>
          <tr>
            {extraColumns > 0 && (
              <th scope="col">
                <span className="visually-hidden">选择</span>
              </th>
            )}
            {columns.map((column, index) => (
              <th key={column.key} scope="col">
                <span className="skeleton-bar" style={{ width: `${58 + (index % 3) * 12}%` }} />
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {skeletonRows.map((rowId, rowIndex) => (
            <tr key={rowId} className="table-skeleton-row">
              {extraColumns > 0 && <td />}
              {columns.map((column, columnIndex) => (
                <td key={column.key}>
                  <span
                    className="skeleton-bar"
                    style={{ width: `${48 + ((rowIndex + columnIndex) % 4) * 12}%` }}
                  />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function computeVirtualRangeKey(virtual: boolean, items: readonly { index: number }[]): string {
  if (!virtual) return "";
  return `${items[0]?.index ?? -1}:${items[items.length - 1]?.index ?? -1}`;
}

export interface TableSelection<T> {
  selected: ReadonlySet<string>;
  onToggle: (key: string, selected: boolean) => void;
  onTogglePage?: (selected: boolean) => void;
  selectable?: (row: T) => boolean;
  rowLabel?: (row: T) => string;
  selectAllLabel?: string;
}

export interface TableVirtualization {
  /** Fixed row height in CSS px; virtualized tables assume single-line rows. */
  rowHeight: number;
  overscan?: number;
}

/**
 * Rows the table mounts plus the spacers that keep the full table height.
 * Element windowing scrolls inside `.table-scroll`; page windowing keeps the
 * table at its full height and lets the document scroll instead.
 */
function useVirtualRows<T>({
  rows,
  element,
  page,
  rowExpansion,
  scrollRef,
}: {
  rows: T[];
  element?: TableVirtualization;
  page?: TableVirtualization;
  rowExpansion: boolean;
  scrollRef: RefObject<HTMLElement | null>;
}) {
  const elementVirtual = Boolean(element) && !rowExpansion;
  const pageVirtual = Boolean(page) && !rowExpansion;
  const virtual = elementVirtual || pageVirtual;
  const [scrollMargin, setScrollMargin] = useState(0);
  // Page-scroll windowing: measure the table's offset so the virtual items
  // line up with the document scroll; the section/document observers and
  // window resizes re-measure it when filters above the table move it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: scrollRef is a stable ref; the effect re-measures when pageVirtual toggles or the observed layout changes.
  useLayoutEffect(() => {
    if (!pageVirtual) return;
    const host = scrollRef.current;
    if (!host) return;
    const update = () => {
      const current = scrollRef.current;
      if (!current) return;
      setScrollMargin(Math.round(current.getBoundingClientRect().top + window.scrollY));
    };
    update();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    // Observe the section and the document: filters or a paused note above
    // the table change the document height and move the table's offset.
    observer?.observe(host);
    observer?.observe(document.documentElement);
    window.addEventListener("resize", update);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", update);
    };
  }, [pageVirtual]);
  const virtualizer = useVirtualizer({
    count: elementVirtual ? rows.length : 0,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => element?.rowHeight ?? 52,
    overscan: element?.overscan ?? 8,
    initialRect: { width: 0, height: 600 },
    enabled: elementVirtual,
  });
  const windowVirtualizer = useWindowVirtualizer({
    count: pageVirtual ? rows.length : 0,
    estimateSize: () => page?.rowHeight ?? 52,
    overscan: page?.overscan ?? 8,
    scrollMargin,
    enabled: pageVirtual,
  });
  const rowHeight = (elementVirtual ? element?.rowHeight : page?.rowHeight) ?? 52;
  const virtualItems = elementVirtual
    ? virtualizer.getVirtualItems()
    : pageVirtual
      ? windowVirtualizer.getVirtualItems()
      : [];
  const waitingForMeasure = virtual && virtualItems.length === 0;
  const firstVirtual = virtualItems[0];
  const lastVirtual = virtualItems[virtualItems.length - 1];
  const virtualTop = waitingForMeasure
    ? 0
    : Math.max(0, (firstVirtual?.start ?? 0) - (pageVirtual ? scrollMargin : 0));
  const virtualBottom = waitingForMeasure
    ? Math.max(0, (rows.length - Math.min(rows.length, virtualFallbackRows)) * rowHeight)
    : lastVirtual
      ? Math.max(
          0,
          (elementVirtual ? virtualizer.getTotalSize() : windowVirtualizer.getTotalSize()) -
            lastVirtual.end +
            (pageVirtual ? scrollMargin : 0),
        )
      : 0;
  const bodyRows = virtual
    ? waitingForMeasure
      ? rows.slice(0, virtualFallbackRows).map((row, index) => ({ row, index }))
      : virtualItems.flatMap((item) => {
          const row = rows[item.index];
          return row ? [{ row, index: item.index }] : [];
        })
    : rows.map((row, index) => ({ row, index }));
  return {
    virtual,
    elementVirtual,
    virtualRangeKey: computeVirtualRangeKey(virtual, virtualItems),
    virtualTop,
    virtualBottom,
    bodyRows,
  };
}

function SelectAllCheckbox<T>({
  rows,
  rowKey,
  selection,
}: {
  rows: T[];
  rowKey: (row: T) => string;
  selection: TableSelection<T>;
}) {
  const ref = useRef<HTMLInputElement>(null);
  const eligible = rows.filter((row) => selection.selectable?.(row) ?? true);
  const selected = eligible.filter((row) => selection.selected.has(rowKey(row))).length;
  const all = eligible.length > 0 && selected === eligible.length;
  const some = selected > 0 && !all;
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = some;
  }, [some]);
  return (
    <input
      ref={ref}
      type="checkbox"
      aria-label={selection.selectAllLabel ?? "选择本页全部"}
      checked={all}
      disabled={!eligible.length || !selection.onTogglePage}
      onChange={(event) => selection.onTogglePage?.(event.currentTarget.checked)}
    />
  );
}

function RowSelectCheckbox<T>({
  row,
  rowKey,
  selection,
}: {
  row: T;
  rowKey: (row: T) => string;
  selection: TableSelection<T>;
}) {
  const key = rowKey(row);
  const selectable = selection.selectable?.(row) ?? true;
  const label = selection.rowLabel?.(row) ?? key;
  return (
    <input
      type="checkbox"
      aria-label={`选择 ${label}`}
      checked={selection.selected.has(key)}
      disabled={!selectable}
      onChange={(event) => selection.onToggle(key, event.currentTarget.checked)}
    />
  );
}

function PaginationFrame({ leading, children }: { leading?: ReactNode; children?: ReactNode }) {
  return (
    <nav className={`pagination${leading ? " pagination-with-leading" : ""}`} aria-label="表格分页">
      {leading && <div className="pagination-leading">{leading}</div>}
      {children && <div className="pagination-actions">{children}</div>}
    </nav>
  );
}

export function TablePagination({
  nextCursor,
  onNext,
  onPrevious,
  leading,
}: {
  nextCursor?: string | null;
  onNext?: (cursor: string) => void;
  onPrevious?: () => void;
  leading?: ReactNode;
}) {
  return (
    <PaginationFrame leading={leading}>
      <Button variant="secondary" disabled={!onPrevious} onClick={onPrevious}>
        上一页
      </Button>
      <Button
        variant="secondary"
        disabled={!nextCursor || !onNext}
        onClick={() => {
          if (nextCursor) onNext?.(nextCursor);
        }}
      >
        下一页
      </Button>
    </PaginationFrame>
  );
}

export function DataTable<T>({
  caption,
  captionHidden = false,
  columns,
  rows,
  rowKey,
  loading,
  error,
  onRetry,
  emptyTitle = "暂无数据",
  emptyDescription = "这里还没有记录。",
  emptyAction,
  nextCursor,
  onNext,
  onPrevious,
  stickyLastColumn = false,
  rowAttrs,
  rowExpansion,
  selection,
  virtualization,
  windowVirtualization,
  paginationLeading,
  stableColumns = false,
}: {
  caption: string;
  /** Keep the accessible name but drop the visible title when a host heading already names it. */
  captionHidden?: boolean;
  columns: Column<T>[];
  rows: T[];
  rowKey: (row: T) => string;
  loading?: boolean;
  error?: string;
  onRetry?: () => void;
  emptyTitle?: string;
  emptyDescription?: string;
  emptyAction?: ReactNode;
  nextCursor?: string | null;
  onNext?: (cursor: string) => void;
  onPrevious?: () => void;
  /** Keep the last column (usually the row actions) visible in a wide table. */
  stickyLastColumn?: boolean;
  /**
   * Row-level attributes, e.g. native HTML5 drag handlers for an ordered list.
   * `key` and `children` are excluded: React reads `key` from a spread props
   * object after the explicit one, so allowing it would silently rekey rows and
   * carry stale cell state across reloads.
   */
  rowAttrs?: (row: T) => Omit<ComponentPropsWithoutRef<"tr">, "key" | "children"> | undefined;
  rowExpansion?: {
    isExpanded: (row: T) => boolean;
    render: (row: T) => ReactNode;
  };
  selection?: TableSelection<T>;
  /** Window long tables inside a bounded vertical scroll area. */
  virtualization?: TableVirtualization;
  /**
   * Window long tables on the page scroll: the table keeps its full height and
   * the page scrolls, so only the rows inside the viewport stay mounted. Do not
   * combine with `virtualization`.
   */
  windowVirtualization?: TableVirtualization;
  /** Controls rendered at the leading edge of the table paginator. */
  paginationLeading?: ReactNode;
  /**
   * Keep measured column widths instead of letting auto layout reflow on every
   * new row. A column may grow at once but shrinks only after it has been
   * narrower for `COLUMN_SHRINK_DELAY_MS`; the width change is transitioned.
   */
  stableColumns?: boolean;
}) {
  const scrollRef = useRef<HTMLElement | null>(null);
  const tableRef = useRef<HTMLTableElement | null>(null);
  const suppressSelectClickRef = useRef(false);
  const { virtual, elementVirtual, virtualRangeKey, virtualTop, virtualBottom, bodyRows } =
    useVirtualRows({
      rows,
      element: virtualization,
      page: windowVirtualization,
      rowExpansion: Boolean(rowExpansion),
      scrollRef,
    });
  const { widths: columnWidths, shrinking: shrinkingColumns } = useStableColumnWidths(
    tableRef,
    columns,
    rows,
    Boolean(selection),
    stableColumns,
    virtualRangeKey,
  );
  function beginRowDrag(event: ReactPointerEvent<HTMLTableRowElement>, index: number) {
    if (!selection) return;
    const row = rows[index];
    if (!row || !(selection.selectable?.(row) ?? true)) return;
    const target = event.target instanceof Element ? event.target : null;
    const selectCell = Boolean(target?.closest("[data-select-cell]"));
    if (!selectCell) {
      if (event.pointerType === "touch") return;
      if (target?.closest("button,a,input,select,textarea,label,[role='button']")) return;
    }
    const key = rowKey(row);
    const value = !selection.selected.has(key);
    const applied = new Set<string>();
    let moved = false;
    if (!selectCell) {
      event.preventDefault();
      applied.add(key);
      selection.onToggle(key, value);
    }
    const applyAt = (clientX: number, clientY: number) => {
      const element = document.elementFromPoint(clientX, clientY);
      const tr = element?.closest<HTMLTableRowElement>("tr[data-row-index]");
      if (!tr) return;
      const currentIndex = Number(tr.dataset.rowIndex);
      if (!Number.isInteger(currentIndex)) return;
      const current = rows[currentIndex];
      if (!current || !(selection.selectable?.(current) ?? true)) return;
      const currentKey = rowKey(current);
      if (currentIndex !== index && !moved) {
        moved = true;
        applied.add(key);
        selection.onToggle(key, value);
      }
      if (applied.has(currentKey)) return;
      applied.add(currentKey);
      selection.onToggle(currentKey, value);
    };
    const move = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== event.pointerId) return;
      moveEvent.preventDefault();
      applyAt(moveEvent.clientX, moveEvent.clientY);
    };
    const end = (endEvent: PointerEvent) => {
      if (endEvent.pointerId !== event.pointerId) return;
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
      if (moved) {
        suppressSelectClickRef.current = true;
        window.setTimeout(() => {
          suppressSelectClickRef.current = false;
        }, 0);
      }
    };
    window.addEventListener("pointermove", move, { passive: false });
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
  }
  if (loading && !rows.length)
    return <TableSkeleton caption={caption} columns={columns} extraColumns={selection ? 1 : 0} />;
  if (error && !rows.length) return <ErrorState message={error} onRetry={onRetry} />;
  if (!rows.length)
    return (
      <>
        <EmptyState
          title={emptyTitle}
          action={emptyAction ? <div className="table-empty-action">{emptyAction}</div> : undefined}
        >
          {emptyDescription}
        </EmptyState>
        {paginationLeading && <PaginationFrame leading={paginationLeading} />}
      </>
    );
  return (
    <>
      {error && (
        <div className="table-stale" role="status">
          <span>数据可能已过期：{error}</span>
          {onRetry && (
            <Button variant="secondary" onClick={onRetry}>
              重试
            </Button>
          )}
        </div>
      )}
      <section
        ref={scrollRef}
        className={`table-scroll table-scroll-card${stickyLastColumn ? " table-sticky-end" : ""}${elementVirtual ? " table-virtual-scroll" : ""}${stableColumns ? " table-scroll-stable" : ""}`}
        aria-label={caption}
        aria-busy={loading || undefined}
        tabIndex={0}
      >
        <table
          ref={tableRef}
          className={
            stableColumns && Object.keys(columnWidths).length > 0
              ? "table-stable-columns"
              : undefined
          }
          aria-rowcount={virtual ? rows.length + 1 : undefined}
        >
          <caption className={captionHidden ? "visually-hidden" : undefined}>{caption}</caption>
          <thead>
            <tr>
              {selection && (
                <th
                  scope="col"
                  style={
                    columnWidths.__select
                      ? {
                          width: `${columnWidths.__select}px`,
                          transition: shrinkingColumns.has("__select") ? undefined : "none",
                        }
                      : undefined
                  }
                >
                  <SelectAllCheckbox rows={rows} rowKey={rowKey} selection={selection} />
                </th>
              )}
              {columns.map((column) => {
                const headerWidth = columnWidths[column.key];
                return (
                  <th
                    key={column.key}
                    scope="col"
                    style={
                      headerWidth || column.width
                        ? {
                            width: headerWidth ? `${headerWidth}px` : column.width,
                            transition: shrinkingColumns.has(column.key) ? undefined : "none",
                          }
                        : undefined
                    }
                  >
                    {column.header}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {virtual && virtualTop > 0 && (
              <tr className="table-virtual-spacer">
                <td colSpan={columns.length + (selection ? 1 : 0)} style={{ height: virtualTop }} />
              </tr>
            )}
            {bodyRows.map(({ row, index }) => {
              const attrs = rowAttrs?.(row);
              return (
                <Fragment key={rowKey(row)}>
                  <tr
                    {...attrs}
                    data-row-index={index}
                    aria-rowindex={virtual ? index + 2 : undefined}
                    onPointerDown={(event) => {
                      attrs?.onPointerDown?.(event);
                      if (!event.defaultPrevented) beginRowDrag(event, index);
                    }}
                  >
                    {selection && (
                      <td
                        className="table-select-cell"
                        data-select-cell
                        onClickCapture={(event) => {
                          if (!suppressSelectClickRef.current) return;
                          event.preventDefault();
                          event.stopPropagation();
                          suppressSelectClickRef.current = false;
                        }}
                      >
                        <RowSelectCheckbox row={row} rowKey={rowKey} selection={selection} />
                      </td>
                    )}
                    {columns.map((column) => (
                      <td
                        key={column.key}
                        style={
                          column.width || column.minWidth
                            ? { width: column.width, minWidth: column.minWidth }
                            : undefined
                        }
                      >
                        {column.cell(row)}
                      </td>
                    ))}
                  </tr>
                  {rowExpansion?.isExpanded(row) && (
                    <tr className="table-expanded-row">
                      <td colSpan={columns.length + (selection ? 1 : 0)}>
                        {rowExpansion.render(row)}
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
            {virtual && virtualBottom > 0 && (
              <tr className="table-virtual-spacer">
                <td
                  colSpan={columns.length + (selection ? 1 : 0)}
                  style={{ height: virtualBottom }}
                />
              </tr>
            )}
          </tbody>
        </table>
      </section>
      {(onNext || onPrevious) && (
        <TablePagination
          nextCursor={nextCursor}
          onNext={onNext}
          onPrevious={onPrevious}
          leading={paginationLeading}
        />
      )}
    </>
  );
}
