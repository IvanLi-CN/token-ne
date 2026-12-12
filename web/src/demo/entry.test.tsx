// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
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

it("keeps a request deep link through the demo boot navigation", async () => {
  document.body.innerHTML = '<div id="root"></div>';
  window.history.replaceState(
    null,
    "",
    "/live/records?mode=history&demo=requests&demo_preset=default&d_persona=operator&d_network=instant&d_data=full&request=demo-scene-request-3",
  );

  // Static import would auto-mount before this test seeds the deep-link URL.
  ({ demoRuntime: runtime } = await import("./entry"));

  expect(await screen.findByRole("dialog", { name: "请求详情" }, { timeout: 5000 })).toBeTruthy();
  // The fixture keeps its own upstream error object; the drawer renders it in
  // the upstream segment of the failure chain.
  expect(await screen.findAllByText("invalid_request_error")).not.toHaveLength(0);

  fireEvent.click(screen.getByRole("button", { name: "关闭" }));
  await waitFor(() => {
    const params = new URLSearchParams(window.location.search);
    expect(params.get("request")).toBeNull();
  });
});
