/**
 * HUB marketplace normalization. The endpoint is a private HUB extension, so the
 * envelope and field names are matched against every shape observed in the wild;
 * anything unrecognizable fails closed and missing optional fields stay `null`
 * (rendered as 未知) instead of being invented.
 */
import { CompanionError } from "./errors";
import { sanitizeDisplayText } from "./schemas";

export interface HubListing {
  id: string;
  name: string;
  models: string[] | null;
  free: boolean | null;
  priceSummary: string | null;
  /** Numeric input price when the listing exposes one; unit is HUB-defined. */
  priceValue: number | null;
  /** Percent 0-100. */
  successRate: number | null;
  clientRestrictions: string[] | null;
  channelIds: string[] | null;
}

export interface MarketPage {
  listings: HubListing[];
  page: number;
  total: number | null;
  totalPages: number | null;
  hasNext: boolean;
  skipped: number;
}

type Rec = Record<string, unknown>;

const LIST_KEYS = ["data", "items", "channels", "list", "results", "rows", "records", "content"] as const;
const ENVELOPE_KEYS = ["data", "meta", "pagination", "page_info", "pageInfo"] as const;

function asRecord(value: unknown): Rec | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Rec) : null;
}

function field(record: Rec, keys: readonly string[]): unknown {
  for (const key of keys) {
    const value = record[key];
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

function asText(value: unknown): string | null {
  if (typeof value === "string") {
    const text = sanitizeDisplayText(value);
    return text.length > 0 ? text : null;
  }
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

function asNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Number.parseFloat(value.replace(/[^0-9.+-]/g, ""));
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function asBoolean(value: unknown): boolean | null {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") {
    const text = value.trim().toLowerCase();
    if (["true", "yes", "1", "free"].includes(text)) return true;
    if (["false", "no", "0", "paid"].includes(text)) return false;
  }
  return null;
}

function asStringList(value: unknown): string[] | null {
  const direct = typeof value === "string" ? value : null;
  if (direct !== null) {
    return splitList(direct);
  }
  if (Array.isArray(value)) {
    const items = value
      .map((item) => {
        if (typeof item === "number" && Number.isFinite(item)) return String(item);
        if (typeof item === "string") return sanitizeDisplayText(item);
        const record = asRecord(item);
        if (!record) return "";
        return (
          asText(field(record, ["id", "name", "model_id", "modelId", "value", "label", "client"])) ?? ""
        );
      })
      .filter((item) => item.length > 0);
    return items.length > 0 ? unique(items) : null;
  }
  const record = asRecord(value);
  if (record) {
    const nested = field(record, ["models", "model_ids", "modelIDs", "items", "data", "clients"]);
    if (nested !== undefined) return asStringList(nested);
    return asStringList(Object.keys(record).filter((key) => record[key] === true));
  }
  return null;
}

function splitList(text: string): string[] | null {
  const parts = text
    .split(/[,，、;；\n]+/)
    .map((part) => sanitizeDisplayText(part))
    .filter((part) => part.length > 0);
  return parts.length > 0 ? unique(parts) : null;
}

function unique(items: string[]): string[] {
  return [...new Set(items)];
}

function normalizeRate(value: unknown): number | null {
  if (typeof value === "string" && value.includes("%")) {
    const parsed = asNumber(value);
    if (parsed === null || parsed < 0 || parsed > 100) return null;
    return Math.round(parsed * 10) / 10;
  }
  const parsed = asNumber(value);
  if (parsed === null || parsed < 0) return null;
  const percent = parsed <= 1 ? parsed * 100 : parsed;
  if (percent > 100) return null;
  return Math.round(percent * 10) / 10;
}

interface PriceView {
  summary: string | null;
  value: number | null;
  freeTier: boolean | null;
}

function normalizePrice(record: Rec, free: boolean | null): PriceView {
  const text = asText(
    field(record, ["price_summary", "priceSummary", "pricing", "price_text", "priceText", "price"]),
  );
  const pricing = asRecord(record.pricing) ?? asRecord(record.price);
  const input =
    asNumber(field(record, ["input_price", "inputPrice", "prompt_price", "promptPrice", "price"])) ??
    asNumber(pricing ? field(pricing, ["input", "prompt"]) : undefined);
  const output = asNumber(
    field(record, ["output_price", "outputPrice", "completion_price", "completionPrice"]) ??
      (pricing ? field(pricing, ["output", "completion"]) : undefined),
  );
  const explicitFree =
    free ?? asBoolean(field(record, ["is_free", "isFree", "is_free_tier", "isFreeTier", "free"]));
  if (explicitFree === true) return { summary: text ?? "免费", value: 0, freeTier: true };
  const numbers = [input, output].filter((value): value is number => value !== null);
  const freeTier = numbers.length > 0 && numbers.every((price) => price === 0) ? true : null;
  if (text) return { summary: text, value: numbers[0] ?? null, freeTier };
  if (numbers.length === 0) return { summary: null, value: null, freeTier: null };
  const parts: string[] = [];
  if (input !== null) parts.push(`输入 ${input}`);
  if (output !== null) parts.push(`输出 ${output}`);
  return { summary: parts.join(" / "), value: input ?? output, freeTier };
}

function nameOf(record: Rec): string | null {
  return asText(
    field(record, ["name", "channel_name", "channelName", "title", "label", "display_name", "displayName"]),
  );
}

function idOf(record: Rec): string | null {
  return asText(field(record, ["id", "listing_id", "listingId", "channel_id", "channelId", "uuid", "key"]));
}

/** Merge an embedded `channel` object so aliases can be read from either level. */
function flatten(record: Rec): Rec {
  const nested = asRecord(record.channel) ?? asRecord(record.listing);
  return nested ? { ...nested, ...record } : record;
}

export function normalizeListing(raw: Rec): HubListing | null {
  const record = flatten(raw);
  const id = idOf(record);
  const name = nameOf(record);
  if (!id || !name) return null;
  const free = asBoolean(
    field(record, ["is_free", "isFree", "is_free_tier", "isFreeTier", "free"]),
  );
  const price = normalizePrice(record, free);
  const stats = asRecord(record.stats) ?? asRecord(record.metrics);
  const successRate =
    field(record, ["success_rate", "successRate", "success_ratio", "successRatio"]) ??
    (stats ? field(stats, ["success_rate", "successRate", "success_ratio"]) : undefined);
  return {
    id,
    name: sanitizeDisplayText(name),
    models: asStringList(
      field(record, [
        "models",
        "model_ids",
        "modelIDs",
        "supported_models",
        "supportedModels",
        "model_list",
        "capabilities",
      ]),
    ),
    free: free ?? price.freeTier,
    priceSummary: price.summary,
    priceValue: price.value,
    successRate: normalizeRate(successRate),
    clientRestrictions: asStringList(
      field(record, [
        "client_restrictions",
        "clientRestrictions",
        "restrictions",
        "clients",
        "client_types",
        "clientTypes",
        "supported_clients",
        "client_limit",
        "clientLimit",
      ]),
    ),
    channelIds: asStringList(field(record, ["channel_ids", "channelIDs", "channelIds"])),
  };
}

interface EnvelopeScan {
  records: Rec[];
  meta: Rec;
  foundArray: boolean;
}

function findRecords(root: unknown): EnvelopeScan {
  let node: unknown = root;
  const meta: Rec = {};
  for (let depth = 0; depth < 4; depth += 1) {
    if (Array.isArray(node)) {
      const records = node.map(asRecord);
      if (records.length !== node.length || records.some((record) => record === null)) {
        return { records: [], meta, foundArray: false };
      }
      return { records: records as Rec[], meta, foundArray: true };
    }
    const record = asRecord(node);
    if (!record) break;
    for (const key of ENVELOPE_KEYS) {
      const value = asRecord(record[key]);
      if (value) Object.assign(meta, value);
    }
    Object.assign(meta, record);
    for (const key of LIST_KEYS) {
      const value = record[key];
      if (Array.isArray(value)) {
        const records = value.map(asRecord);
        const valid = records.every((entry): entry is Rec => entry !== null);
        return { records: valid ? records : [], meta, foundArray: valid };
      }
    }
    node = record.data;
  }
  return { records: [], meta, foundArray: false };
}

function pageNumber(meta: Rec, keys: readonly string[]): number | null {
  const value = asNumber(field(meta, keys));
  return value !== null && value >= 0 ? Math.trunc(value) : null;
}

function pageFlag(meta: Rec, keys: readonly string[]): boolean | null {
  return asBoolean(field(meta, keys));
}

export function normalizeMarketPayload(payload: unknown, requestedPage: number): MarketPage {
  const scan = findRecords(payload);
  if (!scan.foundArray) {
    throw new CompanionError(
      "hub",
      "schema",
      "HUB 市场响应无法识别：未找到 listing 数组。需要更新 HUB Companion。",
    );
  }
  const normalized: HubListing[] = [];
  for (const record of scan.records) {
    const listing = normalizeListing(record);
    if (listing) normalized.push(listing);
  }
  const skipped = scan.records.length - normalized.length;
  if (scan.records.length > 0 && normalized.length === 0) {
    throw new CompanionError(
      "hub",
      "schema",
      "HUB 市场 listing 缺少可识别的 id/名称字段，需要更新 HUB Companion。",
    );
  }

  const page = pageNumber(scan.meta, ["page", "current_page", "currentPage", "page_index"]) ?? requestedPage;
  const total = pageNumber(scan.meta, ["total", "total_count", "totalCount", "count"]);
  const pageSize = pageNumber(scan.meta, ["page_size", "pageSize", "per_page", "perPage", "limit", "size"]);
  const totalPages =
    pageNumber(scan.meta, ["total_pages", "totalPages", "pages"]) ??
    (total !== null && pageSize !== null ? Math.max(1, Math.ceil(total / pageSize)) : null);
  const explicitNext = pageFlag(scan.meta, ["has_next", "hasNext", "has_more", "hasMore"]);
  let hasNext: boolean;
  if (explicitNext !== null) hasNext = explicitNext;
  else if (total !== null && pageSize !== null) hasNext = page * pageSize < total;
  else if (total === null) hasNext = scan.records.length > 0;
  else hasNext = false; // total without page size cannot prove a next page

  return { listings: normalized, page, total, totalPages, hasNext, skipped };
}

export interface MarketFilters {
  model: string;
  freeOnly: boolean;
  maxPrice: number | null;
  minSuccessRate: number | null;
  client: string;
}

export const EMPTY_FILTERS: MarketFilters = {
  model: "",
  freeOnly: false,
  maxPrice: null,
  minSuccessRate: null,
  client: "",
};

export function filterListings(listings: HubListing[], filters: MarketFilters): HubListing[] {
  const model = filters.model.trim().toLowerCase();
  const client = filters.client.trim().toLowerCase();
  return listings.filter((listing) => {
    if (filters.freeOnly && listing.free !== true) return false;
    if (model && !(listing.models ?? []).some((entry) => entry.toLowerCase().includes(model))) return false;
    if (client) {
      const restrictions = listing.clientRestrictions ?? [];
      if (!restrictions.some((entry) => entry.toLowerCase().includes(client))) return false;
    }
    if (filters.maxPrice !== null) {
      if (listing.priceValue === null || listing.priceValue > filters.maxPrice) return false;
    }
    if (filters.minSuccessRate !== null) {
      if (listing.successRate === null || listing.successRate < filters.minSuccessRate) return false;
    }
    return true;
  });
}
