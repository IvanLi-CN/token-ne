import { describe, expect, it } from "vitest";
import { defaultSystemModelMatch, rankModelMatches } from "./model-match";

describe("upstream model matching", () => {
  it("matches provider and dated IDs against the existing system ID", () => {
    expect(
      defaultSystemModelMatch("openrouter/claude-sonnet-4-20250514", ["claude-sonnet-4"]),
    ).toBe("claude-sonnet-4");
    expect(defaultSystemModelMatch("gpt-4o", ["gpt_4o", "claude-sonnet-4"])).toBe("gpt_4o");
  });

  it("does not auto-select an ambiguous canonical ID", () => {
    expect(
      defaultSystemModelMatch("openai/gpt-4o-2025-01-01", ["gpt-4o", "azure/gpt-4o"]),
    ).toBeUndefined();
  });

  it("does not auto-match a different dated model snapshot", () => {
    expect(
      defaultSystemModelMatch("openai/gpt-4o-2025-01-01", ["gpt-4o-2024-05-13"]),
    ).toBeUndefined();
    expect(defaultSystemModelMatch("openai/gpt-4o-2025-01-01", ["gpt-4o-2025-01-01"])).toBe(
      "gpt-4o-2025-01-01",
    );
    expect(
      defaultSystemModelMatch("openrouter/claude-sonnet-4-20250514", ["claude-sonnet-4"]),
    ).toBe("claude-sonnet-4");
  });

  it("ranks close existing model IDs ahead of unrelated IDs", () => {
    const matches = rankModelMatches("openrouter/gpt-4o-2025-01-01", [
      "claude-sonnet-4",
      "gpt-4o",
      "gpt-4.1",
    ]);
    expect(matches[0]?.value).toBe("gpt-4o");
    expect(matches.some(({ value }) => value === "claude-sonnet-4")).toBe(false);
  });

  it("keeps exact matches first, ignores ambiguous short tokens, and is order independent", () => {
    expect(rankModelMatches("gpt-4o", ["gpt-4.1", "gpt-4o"])[0]?.value).toBe("gpt-4o");
    expect(
      rankModelMatches("4o", ["claude-sonnet-4", "gpt-4o", "gpt-4.1"]).map(({ value }) => value),
    ).toEqual(["gpt-4o"]);
    const forward = rankModelMatches("gpt-4o", ["gpt-4.1", "gpt-4o"])[0];
    const reversed = rankModelMatches("gpt-4o", ["gpt-4o", "gpt-4.1"])[0];
    expect(reversed?.value).toBe(forward?.value);
  });

  it("keeps an exact match above partial variants regardless of input order", () => {
    const variants = ["gpt-4.1", "gpt-4o-mini", "gpt-4o"];
    expect(rankModelMatches("gpt-4o", variants)[0]?.value).toBe("gpt-4o");
    expect(rankModelMatches("gpt-4o", [...variants].reverse())[0]?.value).toBe("gpt-4o");
  });
});
