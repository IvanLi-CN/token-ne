import { describe, expect, it } from "vitest";
import { KEY_NAME_PREFIX } from "../src/userscript/metadata";
import { hubKeyName, sequencedName, upstreamName } from "../src/core/names";

describe("HUB LLM Key naming", () => {
  it("keeps the channel name verbatim instead of transliterating it", () => {
    // A Chinese channel name used to collapse into `token-ne/hub-<random>`.
    expect(hubKeyName("高速渠道", [])).toBe(`${KEY_NAME_PREFIX}高速渠道`);
    expect(hubKeyName("Fast Relay!", [])).toBe(`${KEY_NAME_PREFIX}Fast Relay!`);
  });

  it("appends the next sequence instead of a random suffix", () => {
    expect(hubKeyName("Fast Relay", ["token-ne/Fast Relay"])).toBe("token-ne/Fast Relay_1");
  });

  it("takes the largest existing sequence plus one", () => {
    const taken = ["token-ne/Fast Relay", "token-ne/Fast Relay_2", "token-ne/Fast Relay_10"];
    // 10 is the maximum, so the next free name is _11 — not _3 and not _1.
    expect(hubKeyName("Fast Relay", taken)).toBe("token-ne/Fast Relay_11");
  });

  it("ignores sequences that belong to a different base name", () => {
    expect(hubKeyName("Fast Relay", ["token-ne/Fast Relay Lite_7"])).toBe("token-ne/Fast Relay");
  });

  it("collapses whitespace and falls back when the channel name is blank", () => {
    expect(hubKeyName("  Fast   Relay  ", [])).toBe("token-ne/Fast Relay");
    expect(hubKeyName("   ", [])).toBe("token-ne/HUB 渠道");
  });
});

describe("Managed upstream naming", () => {
  it("uses the channel name alone, with no HUB id suffix", () => {
    expect(upstreamName("Fast Relay")).toBe("Fast Relay");
    expect(upstreamName("高速渠道")).toBe("高速渠道");
  });

  it("is stable for the same channel name", () => {
    expect(upstreamName("Fast Relay")).toBe(upstreamName("Fast Relay"));
  });

  it("sequences a duplicate name", () => {
    expect(upstreamName("Fast Relay", ["Fast Relay"])).toBe("Fast Relay_1");
    expect(upstreamName("Fast Relay", ["Fast Relay", "Fast Relay_1"])).toBe("Fast Relay_2");
  });

  it("keeps the name within the token-ne limit even with a suffix", () => {
    const name = upstreamName("x".repeat(400), ["x".repeat(112)]);
    expect(name.length).toBeLessThanOrEqual(128);
    expect(name.endsWith("_1")).toBe(true);
  });
});

describe("sequenced names", () => {
  it("treats a zero sequence as the first slot rather than skipping it", () => {
    // `_0` is not a sequence this module produces, but a name it sees must not
    // make the next candidate `_0` again.
    expect(sequencedName("base", ["base", "base_0"])).toBe("base_1");
  });

  it("does not mistake a longer number for a prefix match", () => {
    expect(sequencedName("base", ["base", "base_9", "base_10"])).toBe("base_11");
  });
});
