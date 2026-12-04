import { expect, it } from "vitest";
import { areaStrokePath } from "./deployment-summary";

const baseLine = [
  { x: 0, y: 0 },
  { x: 10, y: 0 },
  { x: 20, y: 0 },
];

it("omits zero-value horizontal segments from the step outline", () => {
  const path = areaStrokePath(
    [
      { x: 0, y: 10 },
      { x: 10, y: 0 },
      { x: 20, y: 0 },
    ],
    baseLine,
  );
  expect(path).toBe("M 0 10 L 10 10 L 10 0");
});

it("keeps vertical transitions around a non-zero run", () => {
  const path = areaStrokePath(
    [
      { x: 0, y: 0 },
      { x: 10, y: 10 },
      { x: 20, y: 10 },
      { x: 30, y: 0 },
    ],
    [...baseLine, { x: 30, y: 0 }],
  );
  expect(path).toBe("M 10 0 L 10 10 L 20 10 L 30 10 L 30 0");
});

it("returns no stroke when every bucket is zero", () => {
  const path = areaStrokePath(
    [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
    ],
    baseLine.slice(0, 2),
  );
  expect(path).toBe("");
});
