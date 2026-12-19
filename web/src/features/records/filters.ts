/**
 * Shared filter state for the two record tables: live records and the
 * historical request log. Both pages read and write the same URL query keys,
 * so switching modes keeps the exact same criteria.
 */
export interface RecordFilterState {
  model: string[];
  resolved_model: string;
  upstream: string[];
  downstream_key: string[];
  /** Terminal outcome classification: success, upstream_error, ... */
  outcome: string[];
  /** HTTP status codes as strings, kept uniform with the other option lists. */
  http_status: string[];
  source: string;
}

export const emptyRecordFilters: RecordFilterState = {
  model: [],
  resolved_model: "",
  upstream: [],
  downstream_key: [],
  outcome: [],
  http_status: [],
  source: "",
};

/** Domain outcome labels, shared by the table badges and the filter options. */
export const outcomeLabels: Record<string, string> = {
  success: "成功",
  upstream_error: "上游错误",
  local_error: "本地错误",
  client_disconnected: "客户端断开",
  aborted: "已中止",
};

const outcomeValues = new Set(Object.keys(outcomeLabels));
const canonicalUUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Demo fixtures keep readable `demo-...` identifiers instead of UUIDs.
const demoIdentifier = /^demo-[a-z0-9][a-z0-9-]{0,63}$/;
export const sourceFilterPattern = /^[a-z0-9._-]{1,64}$/;

export function isValidSourceFilter(value: string): boolean {
  return value === "" || sourceFilterPattern.test(value);
}

function isFilterIdentifier(value: string): boolean {
  return canonicalUUID.test(value) || demoIdentifier.test(value);
}

export const outcomeFilterOptions = Object.entries(outcomeLabels).map(([value, label]) => ({
  value,
  label,
}));

export const httpStatusFilterOptions = [
  { value: "200", note: "OK" },
  { value: "201", note: "Created" },
  { value: "204", note: "No Content" },
  { value: "400", note: "Bad Request" },
  { value: "401", note: "Unauthorized" },
  { value: "403", note: "Forbidden" },
  { value: "404", note: "Not Found" },
  { value: "406", note: "Not Acceptable" },
  { value: "408", note: "Request Timeout" },
  { value: "409", note: "Conflict" },
  { value: "410", note: "Gone" },
  { value: "413", note: "Payload Too Large" },
  { value: "422", note: "Unprocessable Entity" },
  { value: "429", note: "Too Many Requests" },
  { value: "500", note: "Internal Server Error" },
  { value: "502", note: "Bad Gateway" },
  { value: "503", note: "Service Unavailable" },
  { value: "504", note: "Gateway Timeout" },
];

const PARAM = {
  model: "model",
  resolved_model: "resolved_model",
  upstream: "upstream",
  downstream_key: "downstream_key",
  outcome: "status",
  http_status: "http_status",
  source: "source",
} as const;

function uniqueStrings(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (value === "" || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

export function readRecordFilters(params: URLSearchParams): RecordFilterState {
  const source = (params.get(PARAM.source) ?? "").trim();
  return {
    model: uniqueStrings(params.getAll(PARAM.model)),
    resolved_model: params.get(PARAM.resolved_model) ?? "",
    upstream: uniqueStrings(
      params.getAll(PARAM.upstream).map((value) => value.toLowerCase()),
    ).filter(isFilterIdentifier),
    downstream_key: uniqueStrings(
      params.getAll(PARAM.downstream_key).map((value) => value.toLowerCase()),
    ).filter(isFilterIdentifier),
    outcome: uniqueStrings(params.getAll(PARAM.outcome)).filter((value) =>
      outcomeValues.has(value),
    ),
    http_status: uniqueStrings(params.getAll(PARAM.http_status)).filter(
      (value) => /^\d{3}$/.test(value) && Number(value) >= 100 && Number(value) <= 599,
    ),
    source: isValidSourceFilter(source) ? source : "",
  };
}

function writeList(params: URLSearchParams, key: string, values: string[]) {
  params.delete(key);
  for (const value of uniqueStrings(values)) params.append(key, value);
}

/** Apply the shared criteria to a query string, preserving unrelated params. */
export function writeRecordFilters(
  current: URLSearchParams,
  next: RecordFilterState,
): URLSearchParams {
  const params = new URLSearchParams(current);
  writeList(params, PARAM.model, next.model);
  if (next.resolved_model === "") params.delete(PARAM.resolved_model);
  else params.set(PARAM.resolved_model, next.resolved_model);
  writeList(
    params,
    PARAM.upstream,
    next.upstream.map((value) => value.toLowerCase()).filter(isFilterIdentifier),
  );
  writeList(
    params,
    PARAM.downstream_key,
    next.downstream_key.map((value) => value.toLowerCase()).filter(isFilterIdentifier),
  );
  writeList(params, PARAM.outcome, next.outcome);
  writeList(params, PARAM.http_status, next.http_status);
  const source = next.source.trim();
  if (!isValidSourceFilter(source) || source === "") params.delete(PARAM.source);
  else params.set(PARAM.source, source);
  return params;
}

/** Stable identity of the criteria for effects and live topic keys. */
export function recordFiltersKey(filters: RecordFilterState): string {
  return JSON.stringify([
    filters.model,
    filters.resolved_model,
    filters.upstream,
    filters.downstream_key,
    filters.outcome,
    filters.http_status,
    filters.source,
  ]);
}

/** Map the shared URL state onto the live.records topic contract. */
export function liveRecordTopicFilters(filters: RecordFilterState) {
  return {
    model: filters.model,
    resolved_model: filters.resolved_model,
    upstream: filters.upstream,
    status: filters.outcome,
    http_status: filters.http_status.map(Number),
    downstream_key: filters.downstream_key,
    source: filters.source,
  };
}
