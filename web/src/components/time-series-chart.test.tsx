// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { roundedStepPath, StepTrend } from "./time-series-chart";

afterEach(cleanup);

describe("rounded step path", () => {
  it("rounds every interior corner with a quadratic curve", () => {
    const path = roundedStepPath(
      [
        { x: 0, y: 10 },
        { x: 10, y: 0 },
        { x: 20, y: 5 },
      ],
      3,
    );
    expect(path.startsWith("M 0 10")).toBe(true);
    expect(path).toContain("Q");
  });

  it("falls back to sharp corners when a segment cannot fit the radius", () => {
    const path = roundedStepPath(
      [
        { x: 0, y: 10 },
        { x: 0.6, y: 9 },
        { x: 1.2, y: 9 },
      ],
      3,
    );
    expect(path).not.toContain("Q");
  });
});

describe("trend stroke", () => {
  it("renders the mini trend with rounded corners and caps", () => {
    const { container } = render(
      <StepTrend
        points={[
          { at: 0, value: 1 },
          { at: 60_000, value: 2 },
          { at: 120_000, value: 0 },
        ]}
        color="var(--series-1)"
        valueFormatter={String}
        labelFormatter={String}
      />,
    );
    const path = container.querySelector("path");
    expect(path?.getAttribute("d")).toContain("Q");
    expect(path?.getAttribute("stroke-linecap")).toBe("round");
    expect(path?.getAttribute("stroke-linejoin")).toBe("round");
    expect(container.querySelector("title")).toBeNull();
  });
});
