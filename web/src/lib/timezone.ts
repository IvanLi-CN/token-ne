import { useQuery } from "@tanstack/react-query";
import { settingsApi } from "./api";
import { queryKeys } from "./query-client";

/** Human offset for an IANA zone, e.g. "UTC+8". Unknown zones stay verbatim. */
export function zoneOffsetLabel(zone: string | undefined): string {
  if (!zone || zone === "UTC") return "UTC";
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      timeZoneName: "shortOffset",
    }).formatToParts(new Date());
    const offset = parts.find((part) => part.type === "timeZoneName")?.value;
    return offset ? offset.replace("GMT", "UTC") : zone;
  } catch {
    return zone;
  }
}

/** Zone name plus offset, collapsing the redundant "UTC（UTC）" form. */
export function zoneLabel(zone: string | undefined): string {
  if (!zone) return "业务时区";
  return zone === "UTC" ? "UTC" : `${zone}（${zoneOffsetLabel(zone)}）`;
}

/**
 * Every region the browser knows, plus UTC and the browser's own zone. The raw
 * list is unsorted across engines, so the control sorts it for the operator.
 */
export function timezoneOptions(): string[] {
  const supported = supportedTimeZones();
  const zones = new Set(supported);
  zones.add("UTC");
  const local = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (local) zones.add(local);
  return [...zones].sort((a, b) => a.localeCompare(b));
}

function supportedTimeZones(): string[] {
  // TypeScript's lib may omit supportedValuesOf even when the engine has it.
  const intl = Intl as typeof Intl & { supportedValuesOf?: (key: string) => string[] };
  if (typeof intl.supportedValuesOf !== "function") return [];
  return intl.supportedValuesOf("timeZone");
}

/**
 * The effective business timezone shared by the KPI day boundary and cron
 * wall-clock times. Read-only consumers fall back to an unlabeled zone when the
 * settings query is unavailable instead of inventing UTC.
 */
export function useBusinessTimezone(): { zone?: string; origin?: string } {
  const query = useQuery({
    queryKey: queryKeys.generalSettings,
    queryFn: ({ signal }) => settingsApi.getGeneral(signal),
    staleTime: 60_000,
    retry: false,
  });
  return { zone: query.data?.timezone, origin: query.data?.effective_source?.timezone };
}
