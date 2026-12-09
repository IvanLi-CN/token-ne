// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createQueryClient, queryKeys } from "../../lib/query-client";
import { ScheduleControl } from "./cron";

afterEach(cleanup);

describe("ScheduleControl disabled presets", () => {
  it("keeps the console tooltip reachable without a native title", async () => {
    const queryClient = createQueryClient();
    queryClient.setQueryData(queryKeys.generalSettings, {
      timezone: "Asia/Shanghai",
      effective_source: { timezone: "Asia/Shanghai" },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <ScheduleControl value="*/5 * * * *" onChange={() => {}} disabled />
      </QueryClientProvider>,
    );
    const preset = screen.getByRole("button", { name: "每 5 分钟" });
    expect(preset.getAttribute("title")).toBeNull();

    fireEvent.focus(preset);
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip.textContent).toBe("每 5 分钟");
  });
});
