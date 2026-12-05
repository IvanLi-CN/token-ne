import { configure } from "@testing-library/react";

// The full suite runs several React apps in parallel; keep async UI waits from
// failing on scheduler contention rather than a real missing element.
configure({ asyncUtilTimeout: 5000 });

// jsdom implements no layout, so it has no scrollIntoView at all. Panels call it
// to keep a reordered or recreated row in view; without a stub those calls throw
// inside requestAnimationFrame, outside any test's error boundary.
if (typeof Element !== "undefined" && !Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

// Radix tooltips measure their floating content with ResizeObserver. jsdom has
// no layout engine, so provide a no-op that still satisfies the interface.
if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
}

// Radix Select uses pointer capture; jsdom implements neither the pointer API
// nor its capture methods. Stub them so select interactions stay testable.
if (typeof Element !== "undefined" && !Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = () => false;
  Element.prototype.setPointerCapture = () => {};
  Element.prototype.releasePointerCapture = () => {};
}

// React Aria resolves meta tags with CSS.escape, which jsdom does not provide.
if (typeof globalThis.CSS === "undefined") {
  globalThis.CSS = { escape: (value: string) => value } as unknown as typeof CSS;
}
