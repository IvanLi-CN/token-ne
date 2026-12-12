// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { BackToConversations } from "./back-link";

afterEach(cleanup);

describe("BackToConversations", () => {
  it("preserves the session sort from the detail URL", () => {
    render(
      <MemoryRouter initialEntries={["/live/conversations/a/b?sort=cost"]}>
        <BackToConversations />
      </MemoryRouter>,
    );
    expect(screen.getByRole("link", { name: "返回会话列表" }).getAttribute("href")).toBe(
      "/live/sessions?sort=cost",
    );
  });

  it("returns to the default session URL when the detail has no sort", () => {
    render(
      <MemoryRouter initialEntries={["/live/conversations/a/b"]}>
        <BackToConversations />
      </MemoryRouter>,
    );
    expect(screen.getByRole("link", { name: "返回会话列表" }).getAttribute("href")).toBe(
      "/live/sessions",
    );
  });
});
