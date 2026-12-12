import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

/**
 * REQ-RD-010 layout contract. jsdom reports zero for every layout metric, so
 * only a real browser can prove the drawer width, the grids and the
 * no-truncation rule. Fixtures come from the demo runtime.
 */

// fixture ids are 1-based; index 0 is a success and index 2 the first failure
// (index % 4 === 2).
const SUCCESS_REQUEST_ID = "demo-scene-request-1";
const FAILED_REQUEST_ID = "demo-scene-request-3";

async function openDrawer(page: Page, width: number, height: number, id = FAILED_REQUEST_ID) {
  await page.setViewportSize({ width, height });
  await page.goto("/live/records?mode=history&request=" + id);
  const drawer = page.locator(".request-detail-drawer");
  await expect(drawer).toBeVisible();
  // The shell renders with a spinner while the detail query is pending, so wait
  // for real content: an empty drawer makes every overflow check below pass
  // vacuously against an empty NodeList.
  await expect(drawer.locator(".request-detail-readout")).toBeVisible();
  return drawer;
}

test("drawer fills the viewport and keeps the five sections in order", async ({ page }) => {
  const drawer = await openDrawer(page, 1440, 900);
  const box = await drawer.boundingBox();
  expect(box).not.toBeNull();
  // min(1600px, 100vw - 64px) at 1440 is 1376.
  expect(Math.round(box!.width)).toBe(1376);
  // Fixed order: conclusion, failure chain, readout, the flow band (time axis +
  // exchange), then the detail groups. A missing section fails the order check.
  // A section missing from the DOM would silently pass a "exists" check, so
  // compare document order instead.
  const order = await drawer.evaluate((node) => {
    const wanted = [
      ".request-detail-conclusion",
      ".request-detail-chain",
      ".request-detail-readout",
      ".request-detail-flow",
      ".request-detail-body",
    ];
    const found = wanted.map((selector) => node.querySelector(selector));
    if (found.some((el) => el === null)) return found.map((el) => el !== null);
    const tops = found.map((el) => el!.getBoundingClientRect().top);
    return tops.every((top, i) => i === 0 || top >= tops[i - 1]! - 1);
  });
  expect(order).toBe(true);

  // REQ-RD-010: at 1440×900 every section is visible without vertical scroll.
  const content = await drawer.evaluate((node) => {
    const scroller = node.querySelector(".request-detail-content")!;
    return { scroll: scroller.scrollHeight, client: scroller.clientHeight };
  });
  expect(content.scroll, "1440×900 must not scroll").toBeLessThanOrEqual(content.client + 1);
});

test("no value is clipped and the longest fixture wraps instead of truncating", async ({
  page,
}) => {
  // Every tier, not just the widest: the tightest value columns are the ones
  // that clip, and the narrow tiers are where they live.
  for (const [width, height] of [
    [1440, 900],
    [1000, 900],
    [390, 844],
  ] as const) {
    const drawer = await openDrawer(page, width, height);
    const { count, clipped } = await drawer.evaluate((node) => {
      const targets = node.querySelectorAll(
        ".request-detail-fact dd, .request-detail-chain-row b, .request-detail-chain-detail, .request-detail-metric-value, .request-detail-leg-size",
      );
      return {
        count: targets.length,
        clipped: [...targets]
          .filter((el) => el.scrollWidth > el.clientWidth + 1)
          .map((el) => el.textContent?.slice(0, 40) ?? ""),
      };
    });
    expect(count, `values rendered at ${width}x${height}`).toBeGreaterThan(20);
    expect(clipped, `clipped values at ${width}x${height}`).toEqual([]);
  }
});

test("detail blocks and the transfer cards use their documented columns", async ({ page }) => {
  const drawer = await openDrawer(page, 1440, 900);
  const body = await drawer
    .locator(".request-detail-body")
    .evaluate((node) => getComputedStyle(node).gridTemplateColumns.split(" ").length);
  // Two fact blocks share the row; the usage section spans both because its two
  // proportions must share a scale to be comparable.
  expect(body).toBe(2);

  // One card per direction. They share a row, and each hop inside them is the
  // same three columns, which is what makes the four hops comparable.
  const cards = await drawer.locator(".request-detail-transfer-dir");
  expect(await cards.count()).toBe(2);
  const [requestBox, responseBox] = await Promise.all([
    cards.nth(0).boundingBox(),
    cards.nth(1).boundingBox(),
  ]);
  expect(Math.round(requestBox!.y)).toBe(Math.round(responseBox!.y));
  expect(requestBox!.width).toBeCloseTo(responseBox!.width, 0);
  // Both hops of a direction share one four-column row: name, size, encoding,
  // and the compression rate that acted on it.
  const leg = await drawer
    .locator(".request-detail-leg")
    .first()
    .evaluate((node) => getComputedStyle(node).gridTemplateColumns.split(" ").length);
  expect(leg).toBe(4);

  const metricSize = await drawer
    .locator(".request-detail-metric-value")
    .first()
    .evaluate((node) => parseFloat(getComputedStyle(node).fontSize));
  const factSize = await drawer
    .locator(".request-detail-fact dd")
    .first()
    .evaluate((node) => parseFloat(getComputedStyle(node).fontSize));
  expect(metricSize).toBeGreaterThan(factSize);
});

test("the drawer is full-width and stacks detail below 1024", async ({ page }) => {
  const drawer = await openDrawer(page, 1000, 900);
  const box = await drawer.boundingBox();
  expect(Math.round(box!.width)).toBe(1000);
  const body = await drawer
    .locator(".request-detail-body")
    .evaluate((node) => getComputedStyle(node).gridTemplateColumns.split(" ").length);
  expect(body).toBe(1);
});

test("a narrow viewport stacks everything and may scroll", async ({ page }) => {
  const drawer = await openDrawer(page, 390, 844);
  const box = await drawer.boundingBox();
  expect(Math.round(box!.width)).toBe(390);
  const body = await drawer
    .locator(".request-detail-body")
    .evaluate((node) => getComputedStyle(node).gridTemplateColumns.split(" ").length);
  expect(body).toBe(1);
});

test("a failed request renders the three-segment chain in full", async ({ page }) => {
  const drawer = await openDrawer(page, 1440, 900);
  const chain = drawer.locator(".request-detail-chain");
  await expect(chain).toBeVisible();
  const rows = await chain.locator(".request-detail-chain-row").count();
  expect(rows).toBe(3);
  // demo-scene-request-3 is the first hard-failure sample: the gateway rewrote
  // an upstream 502 to 503, and the upstream error object is recorded.
  const upstream = await chain
    .locator('[data-chain="upstream"]')
    .evaluate((node) => node.textContent ?? "");
  expect(upstream).toContain("502");
  expect(upstream).toContain("invalid_request_error");
  const downstream = await chain
    .locator('[data-chain="downstream"]')
    .evaluate((node) => node.textContent ?? "");
  expect(downstream).toContain("503");
  expect(downstream).toContain("upstream_unavailable");
  // A failure that produced no tokens still renders the usage section, and
  // must not invent a money split for a request that was never billed.
  const text = await drawer.innerText();
  expect(text).toContain("用量与费用");
  expect(text).toContain("Token 呢");
});

test("a successful request renders the token and cost split with values", async ({ page }) => {
  const drawer = await openDrawer(page, 1440, 900, SUCCESS_REQUEST_ID);
  const text = await drawer.innerText();
  // Token split and money were dropped once when the drawer was rebuilt;
  // assert the sections and their values instead of trusting a screenshot.
  for (const label of ["用量与费用", "缓存命中率", "缓存节省", "输出速率", "Token 呢", "钱呢"]) {
    expect(text).toContain(label);
  }
  // The captions above are static strings. Require the split itself to carry
  // numbers, or a dropped cost_parts would still satisfy the loop.
  expect(await drawer.locator(".request-detail-proportion-legend li").count()).toBeGreaterThan(0);
  expect(text).toMatch(/\d+(?:\.\d+)?\s*%/);
});
