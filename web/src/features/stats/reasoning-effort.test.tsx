// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ReasoningEffortTable } from "./reasoning-effort";

afterEach(cleanup);

describe("ReasoningEffortTable", () => {
  it("renders the gateway rollup effort rows", () => {
    render(
      <ReasoningEffortTable
        rows={[
          {
            key: "high",
            requests: 3,
            total_tokens: 1200,
            input_tokens: 900,
            cached_input_tokens: 600,
            cached_input_tokens_paired: 300,
            input_tokens_paired: 900,
            cost_usd: 0.25,
          },
        ]}
        loading={false}
        onRetry={() => {}}
      />,
    );
    expect(screen.getByText("high")).toBeTruthy();
    expect(screen.getByText("3")).toBeTruthy();
    expect(screen.getByText("33.3%")).toBeTruthy();
  });

  it("labels an empty effort and marks partially priced rows", () => {
    render(
      <ReasoningEffortTable
        rows={[
          {
            key: "",
            requests: 2,
            total_tokens: 800,
            input_tokens: 600,
            cached_input_tokens: 0,
            cached_input_tokens_paired: 0,
            input_tokens_paired: 600,
            cost_usd: null,
            cost_unknown_requests: 2,
          },
        ]}
        loading={false}
        onRetry={() => {}}
      />,
    );
    expect(screen.getByText("未声明")).toBeTruthy();
    expect(screen.getByText("含未知")).toBeTruthy();
  });
});
