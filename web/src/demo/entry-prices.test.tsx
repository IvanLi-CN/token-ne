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

it("keeps a hash-scoped fallback scene on its route", async () => {
  document.body.innerHTML = '<div id="root"></div>';
  window.history.replaceState(
    null,
    "",
    "/?demo=prices&demo_preset=default&d_persona=operator&d_network=instant&d_data=full",
  );

  // Static import would auto-mount before this test seeds the prices URL.
  ({ demoRuntime: runtime } = await import("./entry"));

  await waitFor(() => {
    expect(window.location.pathname).toBe("/system/models");
    expect(window.location.hash).toBe("#prices");
  });
});
