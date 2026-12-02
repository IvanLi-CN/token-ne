import { describe, expect, it } from "vitest";
import { CompanionError } from "../src/core/errors";
import {
  EMPTY_FILTERS,
  filterListings,
  normalizeMarketPayload,
  type HubListing,
} from "../src/core/market";

describe("HUB marketplace normalization", () => {
  it("normalizes an array response with channel aliases", () => {
    const page = normalizeMarketPayload(
      [
        {
          channel_id: "c-1",
          channel_name: "Fast Relay",
          models: ["gpt-4o", "claude-3"],
          is_free: true,
          success_rate: 0.982,
          client_restrictions: ["Codex", "Claude Code"],
        },
      ],
      1,
    );
    expect(page.listings).toHaveLength(1);
    const listing = page.listings[0]!;
    expect(listing).toMatchObject({
      id: "c-1",
      name: "Fast Relay",
      models: ["gpt-4o", "claude-3"],
      free: true,
      successRate: 98.2,
      clientRestrictions: ["Codex", "Claude Code"],
      priceValue: 0,
    });
    expect(page.skipped).toBe(0);
  });

  it("reads envelopes with data.items and derives pagination", () => {
    const page = normalizeMarketPayload(
      {
        data: {
          items: [{ id: "l1", name: "One" }],
          total: 25,
          page: 1,
          page_size: 10,
        },
        meta: { page: 1 },
      },
      1,
    );
    expect(page.listings[0]?.id).toBe("l1");
    expect(page.total).toBe(25);
    expect(page.totalPages).toBe(3);
    expect(page.hasNext).toBe(true);
  });

  it("honours an explicit has_more flag", () => {
    const page = normalizeMarketPayload(
      { channels: [{ id: "l1", name: "One" }], has_more: false, page: 2 },
      2,
    );
    expect(page.hasNext).toBe(false);
    expect(page.page).toBe(2);
  });

  it("does not guess total pages from a partial page when page_size is missing", () => {
    const page = normalizeMarketPayload(
      { data: { items: [{ id: "l1", name: "One" }], total: 25, page: 3 } },
      3,
    );
    expect(page.total).toBe(25);
    expect(page.totalPages).toBeNull();
    expect(page.hasNext).toBe(false);
  });

  it("keeps missing optional fields as unknown and merges a nested channel", () => {
    const page = normalizeMarketPayload(
      [{ id: "l1", channel: { name: "Nested", models: ["m1"] } }],
      1,
    );
    const listing = page.listings[0]!;
    expect(listing.name).toBe("Nested");
    expect(listing.models).toEqual(["m1"]);
    expect(listing.successRate).toBeNull();
    expect(listing.priceSummary).toBeNull();
    expect(listing.free).toBeNull();
    expect(listing.clientRestrictions).toBeNull();
  });

  it("formats numeric prices without inventing a unit and parses percentages", () => {
    const page = normalizeMarketPayload(
      [
        {
          id: "l1",
          name: "Paid",
          input_price: 1.5,
          output_price: 3,
          success_rate: "97.2%",
          clients: "Codex",
        },
      ],
      1,
    );
    const listing = page.listings[0]!;
    expect(listing.priceSummary).toBe("输入 1.5 / 输出 3");
    expect(listing.priceValue).toBe(1.5);
    expect(listing.successRate).toBe(97.2);
    expect(listing.clientRestrictions).toEqual(["Codex"]);
  });

  it("reads nested capabilities, stats and pricing objects", () => {
    const page = normalizeMarketPayload(
      [
        {
          id: "l1",
          name: "Nested fields",
          capabilities: { models: ["gpt-4o"] },
          stats: { success_rate: "99%" },
          pricing: { input: 0.5, output: 1.5 },
        },
      ],
      1,
    );
    const listing = page.listings[0]!;
    expect(listing.models).toEqual(["gpt-4o"]);
    expect(listing.successRate).toBe(99);
    expect(listing.priceSummary).toBe("输入 0.5 / 输出 1.5");
    expect(listing.priceValue).toBe(0.5);
  });

  it("normalizes numeric channel IDs instead of dropping them", () => {
    const page = normalizeMarketPayload([{ id: "l1", name: "Numeric", channel_ids: [42, "c-9"] }], 1);
    expect(page.listings[0]?.channelIds).toEqual(["42", "c-9"]);
  });

  it("fails closed on an unrecognizable envelope", () => {
    expect(() => normalizeMarketPayload({ hello: "world" }, 1)).toThrowError(CompanionError);
    try {
      normalizeMarketPayload({ hello: "world" }, 1);
    } catch (error) {
      expect((error as CompanionError).kind).toBe("schema");
    }
  });

  it("fails closed when no listing carries an id and name", () => {
    expect(() =>
      normalizeMarketPayload([{ models: ["m1"] }, { success_rate: 0.5 }], 1),
    ).toThrowError(/id\/名称|无法识别/);
  });

  it("counts skipped listings instead of inventing ids or names", () => {
    const page = normalizeMarketPayload(
      [{ id: "l1", name: "Valid" }, { models: ["m1"] }],
      1,
    );
    expect(page.listings).toHaveLength(1);
    expect(page.skipped).toBe(1);
  });
});

describe("market filters", () => {
  const listings: HubListing[] = [
    {
      id: "a",
      name: "A",
      models: ["gpt-4o"],
      free: true,
      priceSummary: "免费",
      priceValue: 0,
      successRate: 99,
      clientRestrictions: ["Codex"],
      channelIds: null,
    },
    {
      id: "b",
      name: "B",
      models: ["claude-3"],
      free: false,
      priceSummary: "输入 2",
      priceValue: 2,
      successRate: 80,
      clientRestrictions: null,
      channelIds: null,
    },
  ];

  it("filters by model, free, price, rate and client restriction", () => {
    expect(filterListings(listings, { ...EMPTY_FILTERS, model: "gpt" }).map((l) => l.id)).toEqual(["a"]);
    expect(filterListings(listings, { ...EMPTY_FILTERS, freeOnly: true }).map((l) => l.id)).toEqual(["a"]);
    expect(filterListings(listings, { ...EMPTY_FILTERS, maxPrice: 1 }).map((l) => l.id)).toEqual(["a"]);
    expect(
      filterListings(listings, { ...EMPTY_FILTERS, minSuccessRate: 90 }).map((l) => l.id),
    ).toEqual(["a"]);
    expect(filterListings(listings, { ...EMPTY_FILTERS, client: "codex" }).map((l) => l.id)).toEqual([
      "a",
    ]);
  });

  it("treats unknown success rate and price as non-matching for numeric filters", () => {
    const unknown: HubListing = {
      id: "c",
      name: "C",
      models: null,
      free: null,
      priceSummary: null,
      priceValue: null,
      successRate: null,
      clientRestrictions: null,
      channelIds: null,
    };
    expect(filterListings([unknown], { ...EMPTY_FILTERS, minSuccessRate: 50 })).toHaveLength(0);
    expect(filterListings([unknown], { ...EMPTY_FILTERS, maxPrice: 50 })).toHaveLength(0);
  });
});
