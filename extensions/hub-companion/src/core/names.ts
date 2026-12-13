import { KEY_NAME_PREFIX } from "../userscript/metadata";

/**
 * Both HUB Key names and token-ne upstream names are create-only: neither can be
 * renamed, and both reject duplicates. A suffix is reserved so `_<n>` fits.
 */
const MAX_NAME = 120;
const MAX_BASE = MAX_NAME - 8;

/** The channel name as the user sees it; only whitespace is normalized. */
export function displayName(sourceName: string, fallback = "HUB 渠道"): string {
  const normalized = sourceName.replace(/\s+/g, " ").trim();
  return normalized.length > 0 ? normalized : fallback;
}

function clip(value: string, max: number): string {
  const points = [...value];
  return points.length <= max ? value : points.slice(0, max).join("").trim();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * A string is iterable, so it is deliberately not accepted as the taken set:
 * `sequencedName(name, "key-1")` would otherwise read characters as names.
 */
type Taken = ReadonlySet<string> | readonly string[];

/**
 * `base`, or `base_<n>` with n = the largest existing `_<digits>` suffix + 1.
 *
 * The sequence is derived from the names that actually exist rather than a stored
 * counter: a counter kept in GM storage would not survive a reinstall or another
 * browser, and it could not see names created outside this script.
 */
export function sequencedName(base: string, existing: Taken): string {
  const clipped = clip(base, MAX_BASE);
  const taken = new Set(existing);
  if (!taken.has(clipped)) return clipped;
  const pattern = new RegExp(`^${escapeRegExp(clipped)}_(\\d+)$`);
  let max = 0;
  for (const name of taken) {
    const match = pattern.exec(name);
    if (!match) continue;
    const sequence = Number(match[1]);
    if (Number.isSafeInteger(sequence) && sequence > max) max = sequence;
  }
  return `${clipped}_${max + 1}`;
}

/** `token-ne/<channel name>`; the prefix marks the keys this script created. */
export function hubKeyName(sourceName: string, existingNames: Taken): string {
  return sequencedName(`${KEY_NAME_PREFIX}${displayName(sourceName)}`, existingNames);
}

/**
 * Managed upstream name: the channel name alone.
 *
 * There is no `[HUB <id>]` suffix any more; association is by `source.hub_key_id`,
 * never by name, so the id does not belong in a user-facing label.
 */
export function upstreamName(sourceName: string, existingNames: Taken = []): string {
  return sequencedName(displayName(sourceName), existingNames);
}
