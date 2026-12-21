// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { upstreamDetailSourceState } from "../upstreams/paths";
import { BackToConversations, BackToUpstreams, upstreamBackTarget } from "./back-link";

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

  it("preserves both working-set and persistent session sorts", () => {
    render(
      <MemoryRouter initialEntries={["/live/conversations/a/b?sort=cost&sessions_sort=tokens"]}>
        <BackToConversations />
      </MemoryRouter>,
    );
    expect(screen.getByRole("link", { name: "返回会话列表" }).getAttribute("href")).toBe(
      "/live/sessions?sort=cost&sessions_sort=tokens",
    );
  });
});

describe("BackToUpstreams", () => {
  it("returns to the live grid when the card supplied the source", () => {
    render(
      <MemoryRouter
        initialEntries={[
          {
            pathname: "/upstreams/demo-scene-upstream-1/conversations",
            state: upstreamDetailSourceState("live"),
          },
        ]}
      >
        <BackToUpstreams />
      </MemoryRouter>,
    );
    const back = screen.getByRole("link", { name: "返回上游运行态" });
    expect(back.getAttribute("href")).toBe("/upstreams?presentation=live");
  });

  it("returns to the list for direct deep links and list rows", () => {
    render(
      <MemoryRouter initialEntries={["/upstreams/demo-scene-upstream-1/settings"]}>
        <BackToUpstreams />
      </MemoryRouter>,
    );
    expect(screen.getByRole("link", { name: "返回上游列表" }).getAttribute("href")).toBe(
      "/upstreams?presentation=list",
    );
    expect(upstreamBackTarget(upstreamDetailSourceState("list"))).toEqual({
      to: "/upstreams?presentation=list",
      label: "返回上游列表",
    });
  });
});
