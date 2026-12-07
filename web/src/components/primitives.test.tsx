// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it } from "vitest";
import { PageHeader } from "./primitives";

afterEach(cleanup);

/**
 * The back control changes the heading layout (a gutter column on wide screens,
 * a two-column grid below the padding breakpoint), so a heading without one
 * must keep the plain page header the other pages already rely on.
 */
function header(back?: React.ReactNode) {
  return render(
    <MemoryRouter>
      <PageHeader title="会话详情" description="demo-scene-cache-7" back={back} />
    </MemoryRouter>,
  );
}

it("keeps a plain page header when no back control is given", () => {
  const { container } = header();
  expect(container.querySelector(".page-header")?.className).toBe("page-header");
});

it("marks the header that carries a back control", () => {
  const { container } = header(<a href="/live">返回会话列表</a>);
  expect(container.querySelector(".page-header")?.className).toBe("page-header page-header--back");
  expect(screen.getByRole("link", { name: "返回会话列表" })).toBeTruthy();
});
