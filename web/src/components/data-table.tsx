// biome-ignore-all lint/a11y/noNoninteractiveTabindex: wide tables are keyboard-scrollable.
import { type ComponentPropsWithoutRef, Fragment, type ReactNode } from "react";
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
}: {
  caption: string;
  columns: readonly { key: string }[];
}) {
  return (
    <section className="table-scroll table-scroll-card" aria-label={caption} aria-busy="true">
      <table>
        <caption className="visually-hidden">{`正在加载${caption}`}</caption>
        <thead>
          <tr>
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
}) {
  if (loading && !rows.length) return <TableSkeleton caption={caption} columns={columns} />;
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
                    <td colSpan={columns.length}>{rowExpansion.render(row)}</td>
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
