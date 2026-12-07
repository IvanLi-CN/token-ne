import { matchRoutes } from "react-router";
import { describe, expect, it } from "vitest";
import { conversationDetailPath, upstreamDetailPath } from "./detail-paths";

const ROUTES = [{ path: "/live/conversations/:downstream_key_id/:prompt_cache_key" }];

/** The route must read back exactly the key the card offered to address. */
function roundTrip(prompt: string) {
  const href = conversationDetailPath({ downstream_key_id: "dk-1", prompt_cache_key: prompt });
  if (href === null) return null;
  return matchRoutes(ROUTES, href)?.[0]?.params?.prompt_cache_key ?? null;
}

describe("conversation detail path", () => {
  it("needs both halves of the affinity key", () => {
    expect(conversationDetailPath({ downstream_key_id: null, prompt_cache_key: "k" })).toBeNull();
    expect(
      conversationDetailPath({ downstream_key_id: "dk-1", prompt_cache_key: null }),
    ).toBeNull();
    expect(conversationDetailPath({ downstream_key_id: "dk-1", prompt_cache_key: "" })).toBeNull();
  });

  it("round-trips every key shape the route can carry", () => {
    for (const prompt of ["plain", "demo-scene-cache-7", "a b", "a/b", "café", "50%", "a%20b"]) {
      expect(roundTrip(prompt), prompt).toBe(prompt);
    }
  });

  it("refuses keys whose segment cannot decode back to itself", () => {
    // A literal %2F survives encoding but not the router's decode: the link
    // would open a different conversation than the one it names.
    expect(
      conversationDetailPath({ downstream_key_id: "dk-1", prompt_cache_key: "a%2Fb" }),
    ).toBeNull();
    expect(
      conversationDetailPath({ downstream_key_id: "dk-1", prompt_cache_key: "a%2fb" }),
    ).toBeNull();
    // The URL parser collapses these before the route ever sees them.
    expect(conversationDetailPath({ downstream_key_id: "dk-1", prompt_cache_key: "." })).toBeNull();
    expect(
      conversationDetailPath({ downstream_key_id: "dk-1", prompt_cache_key: ".." }),
    ).toBeNull();
  });
});

describe("upstream detail path", () => {
  it("builds one encoded segment and never a placeholder", () => {
    expect(upstreamDetailPath("demo-scene-upstream-1")).toBe(
      "/live/upstreams/demo-scene-upstream-1",
    );
    expect(upstreamDetailPath("id with space")).toBe("/live/upstreams/id%20with%20space");
  });
});
