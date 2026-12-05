// biome-ignore-all lint/a11y/noNoninteractiveTabindex: wide tables are keyboard-scrollable.
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  type ComponentPropsWithoutRef,
  Fragment,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useRef,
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
  paginationLeading,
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
  /** Controls rendered at the leading edge of the table paginator. */
  paginationLeading?: ReactNode;
}) {
  const virtual = Boolean(virtualization) && !rowExpansion;
  const scrollRef = useRef<HTMLElement | null>(null);
  const suppressSelectClickRef = useRef(false);
  const virtualizer = useVirtualizer({
    count: virtual ? rows.length : 0,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => virtualization?.rowHeight ?? 52,
    overscan: virtualization?.overscan ?? 8,
    initialRect: { width: 0, height: 600 },
    enabled: virtual,
  });
  const rowHeight = virtualization?.rowHeight ?? 52;
  const virtualItems = virtual ? virtualizer.getVirtualItems() : [];
  const waitingForMeasure = virtual && virtualItems.length === 0;
  const firstVirtual = virtualItems[0];
  const lastVirtual = virtualItems[virtualItems.length - 1];
  const virtualTop = waitingForMeasure ? 0 : (firstVirtual?.start ?? 0);
  const virtualBottom = waitingForMeasure
    ? Math.max(0, (rows.length - Math.min(rows.length, virtualFallbackRows)) * rowHeight)
    : lastVirtual
      ? Math.max(0, virtualizer.getTotalSize() - lastVirtual.end)
      : 0;
  const bodyRows = virtual
    ? waitingForMeasure
      ? rows.slice(0, virtualFallbackRows).map((row, index) => ({ row, index }))
      : virtualItems.flatMap((item) => {
          const row = rows[item.index];
          return row ? [{ row, index: item.index }] : [];
        })
    : rows.map((row, index) => ({ row, index }));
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
        className={`table-scroll table-scroll-card${stickyLastColumn ? " table-sticky-end" : ""}${virtual ? " table-virtual-scroll" : ""}`}
        aria-label={caption}
        aria-busy={loading || undefined}
        tabIndex={0}
      >
        <table aria-rowcount={virtual ? rows.length + 1 : undefined}>
          <caption className={captionHidden ? "visually-hidden" : undefined}>{caption}</caption>
          <thead>
            <tr>
              {selection && (
                <th scope="col">
                  <SelectAllCheckbox rows={rows} rowKey={rowKey} selection={selection} />
                </th>
              )}
              {columns.map((column) => (
                <th key={column.key} scope="col">
                  {column.header}
                </th>
              ))}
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
