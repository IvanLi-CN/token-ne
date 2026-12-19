import { describe, expect, it } from "vitest";
import {
  emptyRecordFilters,
  isValidSourceFilter,
  liveRecordTopicFilters,
  readRecordFilters,
  recordFiltersKey,
  writeRecordFilters,
} from "./filters";

describe("shared record filter URL state", () => {
  it("round-trips repeated criteria and maps outcome to the legacy status key", () => {
    const next = {
      model: ["model-a", "model-b"],
      resolved_model: "model-b",
      upstream: ["AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE"],
      downstream_key: ["11111111-2222-3333-4444-555555555555"],
      outcome: ["success", "upstream_error"],
      http_status: ["200", "503"],
      source: "  gateway  ",
    };
    const written = writeRecordFilters(new URLSearchParams("sort=cost&mode=history"), next);
    expect(written.getAll("model")).toEqual(["model-a", "model-b"]);
    expect(written.getAll("status")).toEqual(["success", "upstream_error"]);
    expect(written.getAll("http_status")).toEqual(["200", "503"]);
    expect(written.get("source")).toBe("gateway");
    expect(written.getAll("upstream")).toEqual(["aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"]);
    expect(written.get("mode")).toBe("history");
    expect(readRecordFilters(written)).toEqual({
      model: ["model-a", "model-b"],
      resolved_model: "model-b",
      upstream: ["aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"],
      downstream_key: ["11111111-2222-3333-4444-555555555555"],
      outcome: ["success", "upstream_error"],
      http_status: ["200", "503"],
      source: "gateway",
    });
  });

  it("drops unknown outcome, prototype keys, malformed UUIDs and invalid source values", () => {
    const state = readRecordFilters(
      new URLSearchParams(
        "status=toString&status=constructor&status=__proto__&status=success&http_status=abc&http_status=999&http_status=200&upstream=not-a-uuid&downstream_key=zzzz&source=Gateway",
      ),
    );
    expect(state.outcome).toEqual(["success"]);
    expect(state.http_status).toEqual(["200"]);
    expect(state.upstream).toEqual([]);
    expect(state.downstream_key).toEqual([]);
    expect(state.source).toBe("");
    expect(readRecordFilters(new URLSearchParams("source=%20gateway%20")).source).toBe("gateway");
    const written = writeRecordFilters(new URLSearchParams("source=old"), {
      ...emptyRecordFilters,
      source: "Gateway",
      upstream: ["not-a-uuid"],
      downstream_key: ["zzzz"],
    });
    expect(written.get("source")).toBeNull();
    expect(written.getAll("upstream")).toEqual([]);
    expect(written.getAll("downstream_key")).toEqual([]);
    expect(isValidSourceFilter("imported-history")).toBe(true);
    expect(isValidSourceFilter("Gateway")).toBe(false);
    expect(isValidSourceFilter("a".repeat(65))).toBe(false);
  });

  it("produces a stable key and maps the live topic contract", () => {
    const base = { ...emptyRecordFilters, outcome: ["aborted"], http_status: ["429"] };
    expect(recordFiltersKey(base)).toBe(recordFiltersKey({ ...base }));
    expect(recordFiltersKey({ ...base, outcome: [] })).not.toBe(recordFiltersKey(base));
    expect(liveRecordTopicFilters(base)).toEqual({
      model: [],
      resolved_model: "",
      upstream: [],
      status: ["aborted"],
      http_status: [429],
      downstream_key: [],
      source: "",
    });
  });
});
