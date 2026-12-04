// biome-ignore-all lint/a11y/noNoninteractiveTabindex: wide tables are keyboard-scrollable.
import { type ComponentPropsWithoutRef, Fragment, type ReactNode, useEffect, useRef } from "react";
import { Button, EmptyState, ErrorState } from "./primitives";

export interface Column<T> {
  key: string;
  header: ReactNode;
  cell: (row: T) => ReactNode;
  width?: string;
  minWidth?: string;
}

const skeletonRows = ["sk-1", "sk-2", "sk-3", "sk-4", "sk-5"] as const;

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

export function TablePagination({
  nextCursor,
  onNext,
  onPrevious,
}: {
  nextCursor?: string | null;
  onNext?: (cursor: string) => void;
  onPrevious?: () => void;
}) {
  return (
    <nav className="pagination" aria-label="表格分页">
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
    </nav>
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
}) {
  if (loading && !rows.length)
    return <TableSkeleton caption={caption} columns={columns} extraColumns={selection ? 1 : 0} />;
  if (error && !rows.length) return <ErrorState message={error} onRetry={onRetry} />;
  if (!rows.length)
    return (
      <EmptyState
        title={emptyTitle}
        action={emptyAction ? <div className="table-empty-action">{emptyAction}</div> : undefined}
      >
        {emptyDescription}
      </EmptyState>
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
        className={`table-scroll table-scroll-card${stickyLastColumn ? " table-sticky-end" : ""}`}
        aria-label={caption}
        aria-busy={loading || undefined}
        tabIndex={0}
      >
        <table>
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
            {rows.map((row) => (
              <Fragment key={rowKey(row)}>
                <tr {...rowAttrs?.(row)}>
                  {selection && (
                    <td>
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
            ))}
          </tbody>
        </table>
      </section>
      {(onNext || onPrevious) && (
        <TablePagination nextCursor={nextCursor} onNext={onNext} onPrevious={onPrevious} />
      )}
    </>
  );
}
