import { describe, expect, it } from "vitest";
import { cacheHitRate } from "./derive";

describe("cacheHitRate", () => {
  it("只用成对已知的两侧计算，未成对总量不参与", () => {
    // 未成对总量刻意与成对总量矛盾：用 input_tokens / cached_input_tokens 会得到 99.9%。
    const rate = cacheHitRate({
      input_tokens: 1000,
      cached_input_tokens: 999,
      input_tokens_paired: 200,
      cached_input_tokens_paired: 50,
    });
    expect(rate).toBe(0.25);
  });

  it("没有同时记录两侧的行时返回 null，不按 0 计入", () => {
    expect(
      cacheHitRate({
        input_tokens: 1000,
        cached_input_tokens: 0,
        input_tokens_paired: 0,
        cached_input_tokens_paired: 0,
      }),
    ).toBeNull();
  });
});
