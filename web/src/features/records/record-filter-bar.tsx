import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { MultiSelect, type MultiSelectOption } from "../../components/multi-select";
import { Button, Input } from "../../components/primitives";
import { SearchSelect } from "../../components/search-select";
import { queryKeys } from "../../lib/query-client";
import { keysApi } from "../keys/api";
import { modelsApi } from "../models/api";
import { upstreamsApi } from "../upstreams/api";
import {
  emptyRecordFilters,
  httpStatusFilterOptions,
  isValidSourceFilter,
  outcomeFilterOptions,
  type RecordFilterState,
} from "./filters";

function toggleValue(values: string[], value: string): string[] {
  return values.includes(value) ? values.filter((item) => item !== value) : [...values, value];
}

function MultiFilter({
  label,
  options,
  selected,
  onChange,
  placeholder,
  searchPlaceholder,
}: {
  label: string;
  options: MultiSelectOption[];
  selected: string[];
  onChange: (next: string[]) => void;
  placeholder: string;
  searchPlaceholder: string;
}) {
  const [query, setQuery] = useState("");
  return (
    <div className="grid min-w-0 gap-1 text-xs">
      <span>{label}</span>
      <MultiSelect
        label={label}
        contentClassName="request-filter-menu"
        options={options}
        selected={selected}
        onToggle={(value) => onChange(toggleValue(selected, value))}
        query={query}
        onQueryChange={setQuery}
        placeholder={placeholder}
        searchPlaceholder={searchPlaceholder}
        emptyText="没有匹配的选项"
      />
    </div>
  );
}

/**
 * One filter row for both record tables. Every control applies immediately;
 * the source field is debounced 300ms, applies on Enter/blur, and rejects
 * values outside the server's source-label alphabet.
 */
export function RecordFilterBar({
  filters,
  onFilters,
  columnSettings,
}: {
  filters: RecordFilterState;
  onFilters: (next: RecordFilterState) => void;
  columnSettings?: ReactNode;
}) {
  const models = useQuery({
    queryKey: queryKeys.models,
    queryFn: ({ signal }) => modelsApi.list(signal),
  });
  const upstreams = useQuery({
    queryKey: queryKeys.upstreams,
    queryFn: ({ signal }) => upstreamsApi.list(signal),
  });
  const keys = useQuery({
    queryKey: queryKeys.keys,
    queryFn: ({ signal }) => keysApi.list(signal),
  });
  const resolvedId = useId();
  const sourceId = useId();
  const [sourceDraft, setSourceDraft] = useState(filters.source);
  const sourceInvalid = !isValidSourceFilter(sourceDraft.trim());
  // Keep the latest criteria in refs so a live SSE rerender cannot restart the
  // debounce timer while the user is still typing.
  const filtersRef = useRef(filters);
  filtersRef.current = filters;
  const onFiltersRef = useRef(onFilters);
  onFiltersRef.current = onFilters;

  useEffect(() => {
    setSourceDraft(filters.source);
  }, [filters.source]);

  useEffect(() => {
    const trimmed = sourceDraft.trim();
    if (sourceDraft === filters.source || !isValidSourceFilter(trimmed)) return;
    const timer = window.setTimeout(() => {
      onFiltersRef.current({ ...filtersRef.current, source: trimmed });
    }, 300);
    return () => window.clearTimeout(timer);
  }, [sourceDraft, filters.source]);

  const modelOptions: MultiSelectOption[] = (models.data ?? []).map((model) => ({
    value: model.model_id,
  }));
  const resolvedModelOptions = [
    { value: "", label: "全部模型" },
    ...modelOptions,
    ...(filters.resolved_model &&
    !modelOptions.some((option) => option.value === filters.resolved_model)
      ? [{ value: filters.resolved_model, label: filters.resolved_model }]
      : []),
  ];
  const upstreamOptions: MultiSelectOption[] = (upstreams.data ?? []).map((upstream) => ({
    value: upstream.id.toLowerCase(),
    label: upstream.name,
    keywords: upstream.id.toLowerCase(),
  }));
  const keyOptions: MultiSelectOption[] = (keys.data ?? []).map((key) => ({
    value: key.id.toLowerCase(),
    label: key.name,
    note: key.key_prefix,
    keywords: [key.id, key.key_prefix].filter(Boolean).join(" ").toLowerCase(),
  }));

  const applySourceNow = () => {
    const trimmed = sourceDraft.trim();
    setSourceDraft(trimmed);
    if (isValidSourceFilter(trimmed) && trimmed !== filtersRef.current.source) {
      onFiltersRef.current({ ...filtersRef.current, source: trimmed });
    }
  };

  return (
    <form
      className="live-filter-bar"
      aria-label="记录筛选"
      onSubmit={(event) => {
        event.preventDefault();
        applySourceNow();
      }}
    >
      <MultiFilter
        label="模型"
        options={modelOptions}
        selected={filters.model}
        onChange={(model) => onFilters({ ...filters, model })}
        placeholder="全部模型"
        searchPlaceholder="搜索模型"
      />
      <label className="grid min-w-0 gap-1 text-xs" htmlFor={resolvedId}>
        解析后模型
        <SearchSelect
          id={resolvedId}
          label="解析后模型"
          value={filters.resolved_model}
          options={resolvedModelOptions}
          onChange={(resolved_model) => onFilters({ ...filters, resolved_model })}
          placeholder="全部模型"
          searchPlaceholder="搜索模型"
          emptyText="没有匹配的模型"
        />
      </label>
      <MultiFilter
        label="上游"
        options={upstreamOptions}
        selected={filters.upstream}
        onChange={(upstream) => onFilters({ ...filters, upstream })}
        placeholder="全部上游"
        searchPlaceholder="搜索上游名称或 ID"
      />
      <MultiFilter
        label="下游 Key"
        options={keyOptions}
        selected={filters.downstream_key}
        onChange={(downstream_key) => onFilters({ ...filters, downstream_key })}
        placeholder="全部 Key"
        searchPlaceholder="搜索名称、ID 或 key 值"
      />
      <MultiFilter
        label="结果分类"
        options={outcomeFilterOptions}
        selected={filters.outcome}
        onChange={(outcome) => onFilters({ ...filters, outcome })}
        placeholder="全部结果"
        searchPlaceholder="搜索结果分类"
      />
      <MultiFilter
        label="HTTP 状态"
        options={httpStatusFilterOptions}
        selected={filters.http_status}
        onChange={(http_status) => onFilters({ ...filters, http_status })}
        placeholder="全部状态"
        searchPlaceholder="搜索状态码"
      />
      <label className="grid min-w-0 gap-1 text-xs" htmlFor={sourceId}>
        来源
        <Input
          id={sourceId}
          name="source"
          value={sourceDraft}
          onChange={(event) => setSourceDraft(event.target.value)}
          onBlur={applySourceNow}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
            event.preventDefault();
            applySourceNow();
          }}
          placeholder="实例或来源"
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          maxLength={64}
          pattern="[a-z0-9._-]*"
          aria-invalid={sourceInvalid || undefined}
        />
        {sourceInvalid ? (
          <span className="text-[10px] text-error">
            仅支持小写字母、数字、点、下划线和连字符（最多 64 字符）
          </span>
        ) : null}
      </label>
      <Button
        type="button"
        variant="secondary"
        onClick={() => {
          setSourceDraft("");
          onFilters(emptyRecordFilters);
        }}
      >
        清空筛选
      </Button>
      {columnSettings ? <div className="ml-auto">{columnSettings}</div> : null}
    </form>
  );
}
