import { describe, expect, it } from "vitest";
import {
  isUpstreamDetailTab,
  upstreamDetailPath,
  upstreamDetailSource,
  upstreamDetailSourceState,
  upstreamDetailTabs,
} from "./paths";

describe("upstream detail path", () => {
  it("builds the canonical tab URL with an encoded segment", () => {
    expect(upstreamDetailPath("demo-scene-upstream-1")).toBe(
      "/upstreams/demo-scene-upstream-1/conversations",
    );
    expect(upstreamDetailPath("demo-scene-upstream-1", "settings")).toBe(
      "/upstreams/demo-scene-upstream-1/settings",
    );
    expect(upstreamDetailPath("id with space", "models")).toBe(
      "/upstreams/id%20with%20space/models",
    );
  });

  it("accepts only the five detail tabs", () => {
    for (const tab of ["conversations", "models", "records", "route", "settings"]) {
      expect(isUpstreamDetailTab(tab)).toBe(true);
    }
    expect(isUpstreamDetailTab("edit")).toBe(false);
    expect(isUpstreamDetailTab("bogus")).toBe(false);
    expect(isUpstreamDetailTab(null)).toBe(false);
  });

  it("keeps settings as the final detail tab", () => {
    expect(upstreamDetailTabs).toEqual(["conversations", "models", "records", "route", "settings"]);
  });

  it("reads only a source this app wrote", () => {
    expect(upstreamDetailSource(upstreamDetailSourceState("live"))).toBe("live");
    expect(upstreamDetailSource(upstreamDetailSourceState("list"))).toBe("list");
    expect(upstreamDetailSource(undefined)).toBe("list");
    expect(upstreamDetailSource({ upstreamDetailFrom: "elsewhere" })).toBe("list");
  });
});
