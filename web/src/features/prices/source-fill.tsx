import * as Dialog from "@radix-ui/react-dialog";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { FieldFailure } from "../../components/field-errors";
import { Button, EmptyState, Input, Spinner, StatusBadge } from "../../components/primitives";
import { Select } from "../../components/select";
import { priceSourceCatalogApi, pricesApi, type SourceModel } from "../../lib/api";
import { formatPrice } from "../../lib/format";
import { queryKeys } from "../../lib/query-client";

export type SourceFillSummary = { sourceModelId: string; filled: number; missing: number };

/**
 * The editor's `从价格源填入` control: the toggle, the draft summary and the
 * unsaved marker. It stays inside the open editor and never publishes.
 */
export function SourceFillControl({
  ledgerId,
  modelId,
  disabled,
  fill,
  dirty,
  onPick,
}: {
  ledgerId?: string;
  modelId?: string;
  disabled?: boolean;
  fill?: SourceFillSummary;
  dirty: boolean;
  onPick: (sourceId: string, row: SourceModel) => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="secondary" onClick={() => setOpen(true)} disabled={disabled || !ledgerId}>
          从价格源填入
        </Button>
        {fill && (
          <span className="muted text-xs">
            已填入 {fill.filled} 项 / 源未提供 {fill.missing} 项
            {fill.sourceModelId ? `（${fill.sourceModelId}）` : ""}
          </span>
        )}
        {fill && dirty && <StatusBadge tone="warning">未保存</StatusBadge>}
      </div>
      {!ledgerId && <p className="muted text-xs">模型尚未返回绑定台账，无法设置价格源映射。</p>}
      {ledgerId && (
        <Dialog.Root open={open} onOpenChange={setOpen}>
          <Dialog.Portal>
            <Dialog.Overlay className="dialog-overlay" />
            <Dialog.Content className="dialog-content">
              <Dialog.Title>从价格源填入</Dialog.Title>
              <Dialog.Description>
                {modelId ? `系统模型 ${modelId}：` : ""}
                选中一行后把该行非空的计费维度写入当前草稿，并把该作用域的价格源映射设为该行。不会保存、不会创建价格修订，也不会排队重算。
              </Dialog.Description>
              <SourceFillPanel
                initialQuery={modelId ?? ""}
                disabled={disabled}
                onPick={(sourceId, row) => {
                  onPick(sourceId, row);
                  setOpen(false);
                }}
              />
              <div className="dialog-actions">
                <Dialog.Close asChild>
                  <Button variant="secondary">关闭</Button>
                </Dialog.Close>
              </div>
            </Dialog.Content>
          </Dialog.Portal>
        </Dialog.Root>
      )}
    </>
  );
}

/**
 * Controlled price-source search for one ledger scope. Picking a row is a
 * draft action: the caller writes the row's non-null dimensions into the draft
 * and records the scope mapping. The panel never saves a timeline or a price.
 */
export function SourceFillPanel({
  initialQuery = "",
  disabled,
  onPick,
}: {
  initialQuery?: string;
  disabled?: boolean;
  onPick: (sourceId: string, row: SourceModel) => void;
}) {
  const sources = useQuery({
    queryKey: queryKeys.priceSources,
    queryFn: ({ signal }) => pricesApi.sources(signal),
  });
  const [sourceId, setSourceId] = useState("builtin");
  // Seed the search with the model being edited so the catalog opens on the
  // rows that likely carry its official price; the operator can still clear it.
  const [q, setQ] = useState(initialQuery);
  const [vendor, setVendor] = useState("");

  useEffect(() => {
    if (sources.data?.length && !sources.data.some((source) => source.id === sourceId)) {
      setSourceId(sources.data[0].id);
    }
  }, [sources.data, sourceId]);

  const catalog = useQuery({
    queryKey: queryKeys.priceSourceCatalog(sourceId, q, vendor),
    queryFn: ({ signal }) => priceSourceCatalogApi.list(sourceId, { q, vendor }, signal),
    enabled: sources.data?.some((source) => source.id === sourceId) ?? false,
  });

  const rows = catalog.data?.data ?? [];
  const vendors = catalog.data?.vendors ?? [];

  return (
    <div className="mt-3 flex flex-col gap-3">
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="grid gap-1 text-sm">
          <span className="muted">价格源</span>
          <Select
            label="价格源"
            value={sourceId}
            onValueChange={setSourceId}
            options={(sources.data ?? []).map((source) => ({
              value: source.id,
              label: source.name,
            }))}
            disabled={disabled || sources.isPending}
          />
        </div>
        <div className="grid gap-1 text-sm">
          <span className="muted">供应商</span>
          <Select
            label="供应商"
            value={vendor}
            onValueChange={setVendor}
            options={[
              { value: "", label: "全部供应商" },
              ...vendors.map((name) => ({ value: name, label: name })),
            ]}
            disabled={disabled || vendors.length === 0}
          />
        </div>
        <div className="grid gap-1 text-sm sm:col-span-2">
          <span className="muted">搜索官方模型 ID、供应商或名称</span>
          <Input
            aria-label="搜索价格源模型"
            placeholder="例如 gpt-4o 或 openai/"
            value={q}
            onChange={(event) => setQ(event.target.value)}
            disabled={disabled}
          />
        </div>
      </div>
      <FieldFailure error={sources.error} />
      {catalog.isPending && (
        <p className="muted flex items-center gap-2 text-xs">
          <Spinner label="正在读取价格源目录…" />
        </p>
      )}
      <FieldFailure error={catalog.error} />
      {catalog.isSuccess && rows.length === 0 && (
        <EmptyState compact title="没有匹配的源行">
          换一个搜索词或供应商，或直接手工填写草稿。
        </EmptyState>
      )}
      {rows.length > 0 && (
        <div className="flex max-h-64 flex-col gap-1 overflow-auto">
          {rows.map((row) => (
            <button
              type="button"
              key={row.source_model_id}
              className="flex flex-col gap-0.5 rounded-lg border border-[var(--border)] p-2 text-left text-xs hover:border-[var(--accent)]"
              disabled={disabled}
              onClick={() => onPick(sourceId, row)}
            >
              <span className="flex flex-wrap items-center gap-2">
                <code className="text-xs break-all">{row.source_model_id}</code>
                {row.vendor && <span className="muted">{row.vendor}</span>}
              </span>
              <span className="muted">
                输入 {formatPrice(row.billing.input_usd_per_mtok)} · 缓存读{" "}
                {formatPrice(row.billing.cached_input_usd_per_mtok)} · 输出{" "}
                {formatPrice(row.billing.output_usd_per_mtok)}
              </span>
            </button>
          ))}
        </div>
      )}
      {catalog.isError && (
        <div>
          <Button variant="secondary" onClick={() => void catalog.refetch()}>
            重试价格源目录
          </Button>
        </div>
      )}
      {catalog.isSuccess && rows.length > 0 && (
        <p className="muted text-xs">{rows.length} 行可填入</p>
      )}
    </div>
  );
}
