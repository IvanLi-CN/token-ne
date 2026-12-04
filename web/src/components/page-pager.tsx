import { Button } from "./primitives";

type PageItem = { key: string; value: number | "gap" };

function pageItems(page: number, pageCount: number): PageItem[] {
  if (pageCount <= 7)
    return Array.from({ length: pageCount }, (_, index) => ({
      key: `page-${index + 1}`,
      value: index + 1,
    }));
  const start = Math.max(2, page - 1);
  const end = Math.min(pageCount - 1, page + 1);
  const items: PageItem[] = [{ key: "page-1", value: 1 }];
  if (start > 2) items.push({ key: "gap-start", value: "gap" });
  for (let value = start; value <= end; value += 1) items.push({ key: `page-${value}`, value });
  if (end < pageCount - 1) items.push({ key: "gap-end", value: "gap" });
  items.push({ key: `page-${pageCount}`, value: pageCount });
  return items;
}

export function PagePager({
  page,
  pageCount,
  total,
  unit,
  label,
  onPageChange,
}: {
  page: number;
  pageCount: number;
  total: number;
  unit: string;
  label: string;
  onPageChange: (page: number) => void;
}) {
  if (total === 0) return null;
  const pages = Math.max(1, pageCount);
  return (
    <nav className="flex flex-wrap items-center justify-between gap-3 pt-3" aria-label={label}>
      <p className="muted text-xs">
        共 {total} {unit} · 第 {page}/{pages} 页
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          key="pager-previous"
          variant="secondary"
          disabled={page <= 1}
          onClick={() => onPageChange(Math.max(1, page - 1))}
        >
          上一页
        </Button>
        {pageItems(page, pages).map(({ key, value }) =>
          value === "gap" ? (
            <span key={key} className="muted px-1 text-xs" aria-hidden="true">
              …
            </span>
          ) : (
            <Button
              key={key}
              variant={value === page ? "primary" : "secondary"}
              aria-label={`第 ${value} 页`}
              aria-current={value === page ? "page" : undefined}
              onClick={() => onPageChange(value)}
            >
              {value}
            </Button>
          ),
        )}
        <Button
          key="pager-next"
          variant="secondary"
          disabled={page >= pages}
          onClick={() => onPageChange(Math.min(pages, page + 1))}
        >
          下一页
        </Button>
      </div>
    </nav>
  );
}
