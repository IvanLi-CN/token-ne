import { describe, expect, it } from "vitest";
import type { KeyValueStore } from "../src/core/ports";
import {
  clampPosition,
  clearStoredPosition,
  dragTo,
  exceedsDragThreshold,
  parseStoredPosition,
  readStoredPosition,
  serializePosition,
  writeStoredPosition,
} from "../src/userscript/panel-position";

const size = { width: 140, height: 40 };
const viewport = { width: 1000, height: 800 };

describe("launcher position", () => {
  it("round-trips a stored pair and rejects anything else", () => {
    expect(parseStoredPosition("24,120")).toEqual({ right: 24, bottom: 120 });
    expect(serializePosition({ right: 24.4, bottom: 119.6 })).toBe("24,120");
    for (const raw of [null, "", "12", "a,3", "1,2,3", "NaN,5"]) {
      expect(parseStoredPosition(raw)).toBeNull();
    }
  });

  it("keeps the launcher fully inside the viewport", () => {
    expect(clampPosition({ right: -50, bottom: 5000 }, size, viewport)).toEqual({
      right: 4,
      bottom: 800 - size.height - 4,
    });
    expect(clampPosition({ right: 9999, bottom: 10 }, size, viewport)).toEqual({
      right: 1000 - size.width - 4,
      bottom: 10,
    });
  });

  it("moves opposite to the pointer delta", () => {
    const session = { x: 500, y: 500, right: 100, bottom: 100 };
    expect(dragTo(session, { x: 400, y: 450 }, size, viewport)).toEqual({ right: 200, bottom: 150 });
    // A drag past the edge clamps instead of parking off-screen.
    expect(dragTo(session, { x: 5000, y: 5000 }, size, viewport)).toEqual({ right: 4, bottom: 4 });
  });

  it("separates a click from a drag", () => {
    const session = { x: 500, y: 500, right: 100, bottom: 100 };
    expect(exceedsDragThreshold(session, { x: 502, y: 501 })).toBe(false);
    expect(exceedsDragThreshold(session, { x: 520, y: 500 })).toBe(true);
  });

  it("keeps a drag that starts in the default bottom-right corner reachable", () => {
    // The launcher itself sits in that corner: a drag must start anywhere on it,
    // and the resulting inset must still leave the whole button on screen.
    const corner = { x: 990, y: 790 };
    // No pointer delta yet: the launcher must not jump on the press itself.
    const held = dragTo({ x: corner.x, y: corner.y, right: 20, bottom: 20 }, corner, size, viewport);
    expect(held).toEqual({ right: 20, bottom: 20 });
    // Pushing out of the corner clamps at the edge instead of going off-screen.
    const pushed = dragTo({ x: corner.x, y: corner.y, right: 20, bottom: 20 }, { x: corner.x + 40, y: corner.y + 40 }, size, viewport);
    expect(pushed).toEqual({ right: 4, bottom: 4 });
    // Dragging inwards moves the launcher; it never leaves the viewport.
    const inward = dragTo({ x: corner.x, y: corner.y, right: 20, bottom: 20 }, { x: 200, y: 200 }, size, viewport);
    expect(inward.right).toBeLessThanOrEqual(viewport.width - size.width - 4);
    expect(inward.bottom).toBeLessThanOrEqual(viewport.height - size.height - 4);
    expect(inward.right).toBeGreaterThan(0);
    expect(inward.bottom).toBeGreaterThan(0);
  });
});

describe("launcher position persistence", () => {
  function memoryStore(): KeyValueStore {
    const values = new Map<string, string>();
    return {
      get: (key) => values.get(key) ?? null,
      set: (key, value) => void values.set(key, value),
      remove: (key) => void values.delete(key),
    };
  }

  it("survives a reload through the key-value store", () => {
    const store = memoryStore();
    expect(readStoredPosition(store)).toBeNull();
    writeStoredPosition(store, { right: 300, bottom: 40 });
    expect(readStoredPosition(store)).toEqual({ right: 300, bottom: 40 });
    clearStoredPosition(store);
    expect(readStoredPosition(store)).toBeNull();
  });

  it("falls back to the default corner when the store throws", () => {
    expect(
      readStoredPosition({
        get: () => {
          throw new Error("GM storage disabled");
        },
        set: () => undefined,
        remove: () => undefined,
      }),
    ).toBeNull();
  });
});
