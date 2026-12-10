import type { DemoState } from "./state-types";

export interface DemoUpstreamEgressConflict {
  id: string;
  name: string;
  reason: string;
}

function demoNonPublicV4(a: number, b: number, c: number): boolean {
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113)
  );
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
    return demoNonPublicV4(Number(v4[1]), Number(v4[2]), Number(v4[3]))
      ? "uses a non-public address"
      : null;
  }
  if (host.includes(":")) {
    const mapped = host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
    if (mapped) {
      const hi = Number.parseInt(mapped[1], 16);
      const lo = Number.parseInt(mapped[2], 16);
      return demoNonPublicV4(hi >> 8, hi & 255, lo >> 8) ? "uses a non-public address" : null;
    }
    if (
      host === "::" ||
      host === "::1" ||
      host.startsWith("fc") ||
      host.startsWith("fd") ||
      host.startsWith("fe80") ||
      host.startsWith("2001:db8:")
    ) {
      return "uses a non-public address";
    }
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

export function demoUpstreamEgressConflict(state: DemoState, baseUrl: string): string | null {
  if (state.upstreamEgress.allow_insecure_upstreams) return null;
  return demoInsecureBaseUrl(baseUrl);
}
