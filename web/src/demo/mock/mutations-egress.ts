import type { DemoState } from "./state-types";

export interface DemoUpstreamEgressConflict {
  id: string;
  name: string;
  reason: string;
}

function demoInsecureBaseUrl(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "invalid URL";
  }
  if (url.protocol !== "https:") return "must use https";
  const host = url.hostname
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "")
    .toLowerCase();
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host === "metadata.google.internal"
  ) {
    return "uses a blocked hostname";
  }
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    ) {
      return "uses a non-public address";
    }
  }
  if (
    host.includes(":") &&
    (host === "::" ||
      host === "::1" ||
      host.startsWith("fc") ||
      host.startsWith("fd") ||
      host.startsWith("fe80"))
  ) {
    return "uses a non-public address";
  }
  return null;
}

export function applyUpstreamEgress(
  state: DemoState,
  raw: unknown,
): { reason?: "required" | "invalid" | "conflict"; conflicts?: DemoUpstreamEgressConflict[] } {
  if (typeof raw !== "boolean") return { reason: "required" };
  if (!raw) {
    const conflicts = state.upstreams.flatMap((upstream) => {
      const reason = demoInsecureBaseUrl(upstream.base_url);
      return reason ? [{ id: upstream.id, name: upstream.name, reason }] : [];
    });
    if (conflicts.length > 0) return { reason: "conflict", conflicts };
  }
  state.upstreamEgress = {
    allow_insecure_upstreams: raw,
    effective_source: { allow_insecure_upstreams: "database" },
  };
  return {};
}
