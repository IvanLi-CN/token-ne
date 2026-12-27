import { describe, expect, it } from "vitest";
import type { ModelRoute } from "../../lib/api";
import type { Model } from "../models/api";
import { resolveRequestedModel } from "./route-resolution";

const timestamp = "2026-12-27T00:00:00Z";
const model = (model_id: string, enabled = true): Model => ({
  model_id,
  enabled,
  shutdown_date: null,
  billing: { input_usd_per_mtok: null, cached_input_usd_per_mtok: null, output_usd_per_mtok: null },
  created_at: timestamp,
  updated_at: timestamp,
});
const route = (overrides: Partial<ModelRoute>): ModelRoute => ({
  id: "route",
  pattern: "alias",
  match_type: "exact",
  target_model_id: "target",
  upstream_id: null,
  position: 0,
  enabled: true,
  description: null,
  created_at: timestamp,
  updated_at: timestamp,
  ...overrides,
});

describe("resolveRequestedModel", () => {
  const models = [model("alias"), model("target"), model("other"), model("disabled", false)];

  it("resolves exact and glob rules and falls back to the system model ID", () => {
    const routes = [
      route({ id: "exact", pattern: "alias" }),
      route({
        id: "glob",
        pattern: "oth*",
        match_type: "glob",
        target_model_id: "target",
        position: 1,
      }),
    ];
    expect(resolveRequestedModel("alias", models, routes)).toMatchObject({
      resolvedModel: "target",
      matchedRule: { id: "exact" },
    });
    expect(resolveRequestedModel("other", models, routes)).toMatchObject({
      resolvedModel: "target",
      matchedRule: { id: "glob" },
    });
    expect(resolveRequestedModel("target", models, routes)).toEqual({
      resolvedModel: "target",
      matchedRule: null,
    });
    expect(resolveRequestedModel("missing", models, routes)).toEqual({
      resolvedModel: null,
      matchedRule: null,
    });
  });

  it("tries upstream scopes by ascending upstream_id before the global scope and uses position inside a scope", () => {
    const routes = [
      route({ id: "global", pattern: "alias", target_model_id: "other" }),
      route({ id: "scope-b", pattern: "alias", target_model_id: "other", upstream_id: "b" }),
      route({
        id: "scope-a-late",
        pattern: "alias",
        target_model_id: "other",
        upstream_id: "a",
        position: 1,
      }),
      route({ id: "scope-a-early", pattern: "alias", upstream_id: "a", position: 0 }),
    ];
    expect(resolveRequestedModel("alias", models, routes).matchedRule?.id).toBe("scope-a-early");
    expect(
      resolveRequestedModel(
        "alias",
        models,
        routes.filter((item) => item.id !== "scope-a-early"),
      ).matchedRule?.id,
    ).toBe("scope-a-late");
    expect(
      resolveRequestedModel(
        "alias",
        models,
        routes.filter((item) => !item.id.startsWith("scope-a")),
      ).matchedRule?.id,
    ).toBe("scope-b");
  });

  it("ignores disabled rules and reports a matched rule whose target is unavailable", () => {
    const disabled = [route({ id: "off", enabled: false })];
    expect(resolveRequestedModel("alias", models, disabled)).toEqual({
      resolvedModel: "alias",
      matchedRule: null,
    });
    const broken = [route({ id: "broken", target_model_id: "disabled" })];
    expect(resolveRequestedModel("alias", models, broken)).toEqual({
      resolvedModel: null,
      matchedRule: broken[0],
    });
  });

  it("rejects blank and overlong requested names before matching rules", () => {
    const catchAll = [route({ id: "catch-all", pattern: "*", match_type: "glob" })];
    for (const requested of ["", "   ", "a".repeat(257)]) {
      expect(resolveRequestedModel(requested, models, catchAll)).toEqual({
        resolvedModel: null,
        matchedRule: null,
      });
    }
    const longGlob = [route({ id: "long", pattern: "a*", match_type: "glob" })];
    expect(resolveRequestedModel("a".repeat(256), models, longGlob)).toMatchObject({
      resolvedModel: "target",
      matchedRule: { id: "long" },
    });
  });

  it("lets an earlier glob win over a later exact match", () => {
    const routes = [
      route({ id: "glob", pattern: "oth*", match_type: "glob", position: 0 }),
      route({ id: "exact", pattern: "other", target_model_id: "alias", position: 1 }),
    ];
    expect(resolveRequestedModel("other", models, routes)).toMatchObject({
      resolvedModel: "target",
      matchedRule: { id: "glob" },
    });
  });
});
