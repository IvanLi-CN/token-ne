import { CompanionError } from "./errors";
import { KEY_NAME_PREFIX } from "../userscript/metadata";

const MAX_KEY_SLUG = 32;
const MAX_UPSTREAM_NAME = 128;

export function slugify(value: string, maxLength = MAX_KEY_SLUG): string {
  const ascii = value
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const slug = ascii.slice(0, maxLength).replace(/-+$/g, "");
  return slug.length > 0 ? slug : "hub";
}

function validSuffix(raw: string): string {
  const suffix = raw.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (suffix.length < 4) {
    throw new CompanionError("flow", "config", "随机后缀生成失败，未创建 HUB LLM Key。");
  }
  return suffix.slice(0, 8);
}

/** `token-ne/<slug>-<suffix>`; never reuses an existing HUB Key name. */
export function hubKeyName(
  sourceName: string,
  existingNames: Iterable<string>,
  randomSuffix: () => string,
): string {
  const base = `${KEY_NAME_PREFIX}${slugify(sourceName)}`;
  const taken = new Set(existingNames);
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const name = `${base}-${validSuffix(randomSuffix())}`;
    if (!taken.has(name)) return name;
  }
  throw new CompanionError(
    "flow",
    "config",
    "连续生成的 HUB LLM Key 名称都已存在，请稍后重试。",
  );
}

/** Deterministic, attributable Managed upstream name used for retry pre-checks. */
export function upstreamName(sourceName: string, hubKeyId: string): string {
  const idPart = hubKeyId.replace(/[^A-Za-z0-9]/g, "").slice(0, 8).toLowerCase() || "unknown";
  const suffix = ` [HUB ${idPart}]`;
  const readable = sourceName.replace(/\s+/g, " ").trim() || "HUB 渠道";
  const allow = MAX_UPSTREAM_NAME - suffix.length;
  const trimmed = [...readable].slice(0, allow).join("").trim();
  return `${trimmed}${suffix}`;
}
