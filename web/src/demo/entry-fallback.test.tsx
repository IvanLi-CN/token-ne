// @vitest-environment jsdom
import { cleanup, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import type { DemoRuntime } from "./runtime";

let runtime: DemoRuntime | undefined;

afterEach(() => {
  runtime?.unmount?.();
  runtime = undefined;
  cleanup();
  window.history.replaceState(null, "", "/");
  document.body.innerHTML = "";
});

it("keeps demo search when an unknown path falls back to a scene without a query", async () => {
  document.body.innerHTML = '<div id="root"></div>';
  window.history.replaceState(null, "", "/unknown?demo=overview&demo_preset=default");

  // The entry auto-mounts at import time, so the URL must be seeded first.
  ({ demoRuntime: runtime } = await import("./entry"));

  await waitFor(() => {
    expect(window.location.search.startsWith("?demo=overview")).toBe(true);
    expect(new URLSearchParams(window.location.search).get("demo_preset")).toBe("default");
  });
});
