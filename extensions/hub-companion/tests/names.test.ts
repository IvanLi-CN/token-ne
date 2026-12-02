import { describe, expect, it } from "vitest";
import { KEY_NAME_PREFIX } from "../src/userscript/metadata";
import { hubKeyName, slugify, upstreamName } from "../src/core/names";

describe("HUB LLM Key naming", () => {
  it("prefixes, slugs and suffixes a readable key name", () => {
    const name = hubKeyName("Fast Relay!", [], () => "a1b2");
    expect(name).toBe(`${KEY_NAME_PREFIX}fast-relay-a1b2`);
    expect(name.startsWith(KEY_NAME_PREFIX)).toBe(true);
  });

  it("never reuses an existing key name", () => {
    const suffixes = ["aaaa", "bbbb", "cccc"];
    let index = 0;
    const name = hubKeyName("Fast Relay", ["token-ne/fast-relay-aaaa", "token-ne/fast-relay-bbbb"], () => {
      const value = suffixes[index] ?? "zzzz";
      index += 1;
      return value;
    });
    expect(name).toBe("token-ne/fast-relay-cccc");
  });

  it("falls back to a stable slug for non-ASCII names", () => {
    expect(slugify("高速渠道")).toBe("hub");
    expect(slugify("  ")).toBe("hub");
  });

  it("builds a deterministic attributable upstream name", () => {
    const first = upstreamName("Fast Relay", "key-1");
    expect(first).toBe("Fast Relay [HUB key1]");
    expect(upstreamName("Fast Relay", "key-1")).toBe(first);
    expect(upstreamName("Fast Relay", "key-2")).not.toBe(first);
  });

  it("keeps the upstream name within the token-ne 128 character limit", () => {
    const name = upstreamName("x".repeat(400), "abcdefgh");
    expect(name.length).toBeLessThanOrEqual(128);
    expect(name.endsWith(" [HUB abcdefgh]")).toBe(true);
  });
});
