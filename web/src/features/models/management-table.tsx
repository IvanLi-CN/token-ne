import { type ComponentProps, type ReactNode, useId, useSyncExternalStore } from "react";
import { DataTable, TablePagination } from "../../components/data-table";
import "./management-table.css";

type ManagementTableProps<T> = ComponentProps<typeof DataTable<T>> & {
  /** Record identifier announced by the mobile card's group name. */
  rowLabel?: (row: T) => ReactNode;
  /** Two-column field grid for dense, many-column records such as requests. */
  dense?: boolean;
};

const narrowQuery = "(max-width: 719px)";
function subscribe(onChange: () => void) {
  const media = window.matchMedia?.(narrowQuery);
  media?.addEventListener("change", onChange);
  return () => media?.removeEventListener("change", onChange);
}
const isNarrow = () => window.matchMedia?.(narrowQuery).matches ?? false;
const serverSnapshot = () => false;

// Render a single set of controls so dialogs, pending actions and tab order stay unambiguous.
export function ManagementTable<T>({ rowLabel, dense = false, ...props }: ManagementTableProps<T>) {
  const narrow = useSyncExternalStore(subscribe, isNarrow, serverSnapshot);
  const id = useId();
  const selection = props.selection;
  if (!narrow || props.loading || props.error || !props.rows.length)
    return <DataTable {...props} />;
  return (
    <section
      className={`management-records${dense ? " management-records-dense" : ""}`}
      aria-label={props.caption}
    >
      {!props.captionHidden && <h3>{props.caption}</h3>}
      {props.rows.map((row, index) => {
        const label = rowLabel?.(row);
        const labelId =
          label == null || label === false || label === "" ? undefined : `${id}-${index}`;
        return (
          <fieldset key={props.rowKey(row)} className="min-w-0" aria-labelledby={labelId}>
            {labelId && (
              <span id={labelId} className="visually-hidden">
                {label}
              </span>
            )}
            {selection && (
              <label className="flex items-center gap-2 text-xs">
                <input
                  type="checkbox"
                  aria-label={`选择 ${selection.rowLabel?.(row) ?? props.rowKey(row)}`}
                  checked={selection.selected.has(props.rowKey(row))}
                  disabled={!(selection.selectable?.(row) ?? true)}
                  onChange={(event) =>
                    selection.onToggle(props.rowKey(row), event.currentTarget.checked)
                  }
                />
                选择
              </label>
            )}
            <dl className="management-record">
              {props.columns.map((column) => (
                <div className="management-record-field" key={column.key}>
                  <dt>{column.header}</dt>
                  <dd>{column.cell(row)}</dd>
                </div>
              ))}
            </dl>
            {props.rowExpansion?.isExpanded(row) && (
              <div className="management-record-expanded">{props.rowExpansion.render(row)}</div>
            )}
          </fieldset>
        );
      })}
      {(props.onNext || props.onPrevious) && (
        <TablePagination
          nextCursor={props.nextCursor}
          onNext={props.onNext}
          onPrevious={props.onPrevious}
          leading={props.paginationLeading}
        />
      )}
    </section>
  );
}
