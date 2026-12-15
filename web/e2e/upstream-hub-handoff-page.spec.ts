import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

/**
 * The HUB Companion window loads `/upstreams/hub-handoff/new`. It must be the
 * form alone — no list — and it must hold up at both a desktop and a phone
 * viewport, because the popup is resizable and may open on a phone.
 */

const CREATE = "/upstreams/hub-handoff/new?demo=upstreams-new";
const EDIT = "/upstreams/hub-handoff/demo-scene-upstream-1/edit?demo=upstreams-edit";
const DESKTOP = { width: 1440, height: 900 };
const PHONE = { width: 375, height: 812 };

async function open(page: Page, path: string, size: { width: number; height: number }) {
  await page.setViewportSize(size);
  await page.addInitScript(() => localStorage.setItem("token-ne.demo.panel", "bubble"));
  await page.goto(path);
  await expect(page.locator("main#main-content")).toBeVisible();
}

async function overflow(page: Page) {
  return page.evaluate(() => {
    // clientWidth, not innerWidth: a scrollbar would widen the tolerance by its own width.
    const limit = document.documentElement.clientWidth;
    return {
      doc: [document.documentElement.scrollWidth, document.documentElement.clientWidth],
      outside: [...document.querySelectorAll("main#main-content *")]
        .filter((element) => {
          const box = element.getBoundingClientRect();
          return box.width > 0 && box.height > 0 && (box.right > limit + 1 || box.left < -1);
        })
        .slice(0, 6)
        .map((element) => `${element.tagName}:${element.textContent?.trim().slice(0, 16) ?? ""}`),
    };
  });
}

for (const [label, size] of [
  ["desktop", DESKTOP],
  ["phone", PHONE],
] as const) {
  test(`the handoff create page is the form alone at ${label}`, async ({ page }) => {
    await open(page, CREATE, size);
    await expect(page.getByRole("heading", { name: "创建上游" })).toBeVisible();
    // The list and its drawer must not exist on this route.
    await expect(page.getByRole("heading", { name: "上游连接" })).toHaveCount(0);
    await expect(page.locator("table")).toHaveCount(0);
    await expect(page.locator("[role='dialog']")).toHaveCount(0);

    const result = await overflow(page);
    expect(result.outside).toEqual([]);
    expect(result.doc[0]).toBeLessThanOrEqual(result.doc[1] + 1);
  });

  test(`the handoff edit page is the form alone at ${label}`, async ({ page }) => {
    await open(page, EDIT, size);
    await expect(page.getByRole("heading", { name: "编辑上游" })).toBeVisible();
    await expect(page.locator("table")).toHaveCount(0);
    await expect(page.locator("[role='dialog']")).toHaveCount(0);

    const result = await overflow(page);
    expect(result.outside).toEqual([]);
    expect(result.doc[0]).toBeLessThanOrEqual(result.doc[1] + 1);
  });
}

test("the handoff page shows its title header but no site navigation", async ({ page }) => {
  await open(page, CREATE, PHONE);
  // The page header is part of the page.
  await expect(page.getByRole("heading", { name: "创建上游" })).toBeVisible();
  await expect(page.locator("main#main-content")).toHaveCount(1);
  // The site's navigation bar belongs to the console, not this window.
  await expect(page.locator(".shell-header")).toHaveCount(0);
  await expect(page.locator(".command-nav")).toHaveCount(0);
});

test("the site's own create route opens a standalone page", async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  await page.addInitScript(() => localStorage.setItem("token-ne.demo.panel", "bubble"));
  await page.goto("/upstreams/new?demo=upstreams-new");
  await expect(page.getByRole("heading", { name: "创建上游" })).toBeVisible();
  await expect(page.locator(".upstream-editor-page-frame form")).toBeVisible();
  await expect(page.getByRole("button", { name: "保存上游" })).toBeVisible();
  await expect(page.getByRole("link", { name: "返回上游列表" })).toBeVisible();
  await expect(page.locator("[role='dialog']")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "上游连接" })).toHaveCount(0);
});
