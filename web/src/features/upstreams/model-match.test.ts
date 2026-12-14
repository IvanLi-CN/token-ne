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

  it("ranks close existing model IDs ahead of unrelated IDs", () => {
    const matches = rankModelMatches("openrouter/gpt-4o-2025-01-01", [
      "claude-sonnet-4",
      "gpt-4o",
      "gpt-4.1",
    ]);
    expect(matches[0]?.value).toBe("gpt-4o");
    expect(matches.some(({ value }) => value === "claude-sonnet-4")).toBe(false);
  });
});
