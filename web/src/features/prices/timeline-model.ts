import type { Billing, PriceTimelineSegment } from "../../lib/api";

export const DAY = 86_400_000;
export const MIN = 60_000;
export const HOUR = 3_600_000;
export const MIN_VIEW = 60 * MIN;
export const MAX_VIEW = 3650 * DAY;

export function shiftMonths(date: Date, months: number): Date {
  const shifted = new Date(date.getTime());
  const day = shifted.getDate();
  shifted.setDate(1);
  shifted.setMonth(shifted.getMonth() + months);
  const daysInMonth = new Date(shifted.getFullYear(), shifted.getMonth() + 1, 0).getDate();
  shifted.setDate(Math.min(day, daysInMonth));
  return shifted;
}

/** Default view: the previous 11 months plus the next month. */
export function defaultViewport(): { start: number; end: number } {
  const now = new Date();
  return { start: shiftMonths(now, -11).getTime(), end: shiftMonths(now, 1).getTime() };
}

export type DraftSegment = PriceTimelineSegment & { uid: string; draft?: boolean };

let segmentSeq = 0;

export function newDraftUid(): string {
  segmentSeq += 1;
  return `draft-${Date.now()}-${segmentSeq}`;
}

export function cloneSegment(seg: PriceTimelineSegment & { uid?: string }): DraftSegment {
  return {
    ...seg,
    uid: seg.uid ?? seg.id ?? newDraftUid(),
    tiers: seg.tiers?.map((tier) => ({ ...tier })),
  };
}

export function billingValue(seg: PriceTimelineSegment, key: string): number | null | undefined {
  return (seg as unknown as Record<string, number | null | undefined>)[key];
}

export function withBilling(
  _seg: DraftSegment,
  key: string,
  value: number | null,
): Partial<DraftSegment> {
  return { [key]: value } as Partial<DraftSegment>;
}

export function snapLocalHour(value: number): number {
  const date = new Date(value);
  date.setSeconds(0, 0);
  if (date.getMinutes() >= 30) date.setHours(date.getHours() + 1);
  date.setMinutes(0, 0, 0);
  return date.getTime();
}

export function ms(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function iso(value: number): string {
  return new Date(value).toISOString();
}

export function localInput(value: string | null | undefined): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const local = new Date(date.getTime() - date.getTimezoneOffset() * MIN);
  return local.toISOString().slice(0, 16);
}

export function fromLocalInput(value: string): string {
  if (!value) return "";
  return new Date(value).toISOString();
}

export function segmentEnd(segments: DraftSegment[], index: number, fallback: number): number {
  const explicit = ms(segments[index]?.valid_to);
  const next = index + 1 < segments.length ? ms(segments[index + 1].valid_from) : null;
  if (next === null) return explicit ?? fallback;
  return explicit !== null && explicit < next ? explicit : next;
}

export function isCurrentIndex(segments: DraftSegment[], index: number, now: number): boolean {
  const start = ms(segments[index]?.valid_from);
  return (
    start !== null && start <= now && segmentEnd(segments, index, Number.POSITIVE_INFINITY) > now
  );
}

export function overlapsWindowIndex(
  segments: DraftSegment[],
  index: number,
  start: number,
  end: number,
): boolean {
  const segStart = ms(segments[index]?.valid_from) ?? start;
  const segEnd = segmentEnd(segments, index, end);
  return segEnd > start && segStart < end;
}

export function pickBilling(seg: PriceTimelineSegment): Billing {
  return {
    input_usd_per_mtok: seg.input_usd_per_mtok,
    cached_input_usd_per_mtok: seg.cached_input_usd_per_mtok,
    cache_write_usd_per_mtok: seg.cache_write_usd_per_mtok,
    audio_input_usd_per_mtok: seg.audio_input_usd_per_mtok,
    audio_output_usd_per_mtok: seg.audio_output_usd_per_mtok,
    reasoning_usd_per_mtok: seg.reasoning_usd_per_mtok,
    output_usd_per_mtok: seg.output_usd_per_mtok,
    image_input_usd_per_mtok: seg.image_input_usd_per_mtok,
    cached_image_input_usd_per_mtok: seg.cached_image_input_usd_per_mtok,
    image_output_usd_per_mtok: seg.image_output_usd_per_mtok,
    tiers: seg.tiers?.map((tier) => ({ ...tier })),
  };
}
