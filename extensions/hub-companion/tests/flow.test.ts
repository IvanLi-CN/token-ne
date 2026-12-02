import { describe, expect, it } from "vitest";
import {
  currentKey,
  flowReducer,
  FlowStore,
  FlowTransitionError,
  retainsPlaintext,
  type FlowEvent,
  type FlowKey,
  type FlowState,
} from "../src/core/flow";
import type { HubListing } from "../src/core/market";

const listing: HubListing = {
  id: "listing-1",
  name: "Fast Relay",
  models: ["gpt-4o", "claude-3"],
  free: true,
  priceSummary: "免费",
  priceValue: 0,
  successRate: 99,
  clientRestrictions: ["Codex"],
  channelIds: null,
};

const createdKey: FlowKey = {
  id: "key-1",
  name: "token-ne/fast-relay-ab12",
  projectId: "project-1",
  plaintext: "hub-secret-llm-key",
  imported: false,
};

const importedKey: FlowKey = {
  id: "existing-1",
  name: "existing-key",
  projectId: "project-1",
  plaintext: "hub-secret-imported",
  imported: true,
};

function reduceAll(events: FlowEvent[], initial: FlowState | null = null): FlowState | null {
  return events.reduce<FlowState | null>((state, event) => flowReducer(state, event), initial);
}

const createPrefix: FlowEvent[] = [
  { type: "SELECT_LISTING", listing, projectId: "project-1", modelIds: ["gpt-4o"] },
  { type: "KEY_CREATED", key: createdKey },
  { type: "PROFILE_PINNED" },
  { type: "CANDIDATES_LOADED", models: ["gpt-4o", "claude-3"] },
];

describe("flow state machine", () => {
  it("runs the create path and clears the HUB LLM Key plaintext after the upstream exists", () => {
    const state = reduceAll([
      ...createPrefix,
      {
        type: "MODELS_SELECTED",
        bindings: [{ upstreamModelId: "gpt-4o", modelId: "gpt-4o" }],
      },
      {
        type: "UPSTREAM_CREATED",
        upstreamId: "upstream-1",
        upstreamName: "Fast Relay [HUB key1]",
        adopted: false,
      },
    ]);
    expect(state?.stage).toBe("upstream_created");
    expect(retainsPlaintext(state)).toBe(false);
    expect(JSON.stringify(state)).not.toContain("hub-secret-llm-key");
  });

  it("refuses a new listing while a key still needs manual cleanup", () => {
    const state: FlowState = {
      stage: "needs_cleanup",
      keyId: "key-1",
      keyName: "token-ne/orphan",
      reason: "archive failed",
    };
    expect(() =>
      flowReducer(state, {
        type: "SELECT_LISTING",
        listing,
        projectId: "project-1",
        modelIds: ["gpt-4o"],
      }),
    ).toThrowError(FlowTransitionError);
  });

  it("runs the import path without key_created or profile_pinned", () => {
    const stages: string[] = [];
    let state: FlowState | null = null;
    for (const event of [
      { type: "KEY_IMPORTED", key: importedKey, projectId: "project-1", listing: null },
      { type: "CANDIDATES_LOADED", models: ["gpt-4o"] },
      { type: "MODELS_SELECTED", bindings: [{ upstreamModelId: "gpt-4o", modelId: "gpt-4o" }] },
      { type: "UPSTREAM_CREATED", upstreamId: "u1", upstreamName: "existing [HUB x]", adopted: false },
    ] satisfies FlowEvent[]) {
      state = flowReducer(state, event);
      stages.push(state?.stage ?? "empty");
    }
    expect(stages).toEqual(["key_imported", "key_imported", "models_selected", "upstream_created"]);
  });

  it("drops plaintext and requires archiving after a pin failure", () => {
    const state = reduceAll(
      [
        { type: "SELECT_LISTING", listing, projectId: "project-1", modelIds: ["gpt-4o"] },
        { type: "KEY_CREATED", key: createdKey },
        {
          type: "PIN_FAILED",
          error: { source: "hub", kind: "schema", message: "bad profile", status: 200, retryable: false },
        },
      ],
      null,
    );
    expect(state?.stage).toBe("failed");
    if (state?.stage !== "failed") throw new Error("expected failed");
    expect(state.archiveRequired).toBe(true);
    expect(state.canRetry).toBeNull();
    expect(retainsPlaintext(state)).toBe(false);
    expect(() => flowReducer(state, { type: "RESET" })).toThrowError(FlowTransitionError);
    const archived = flowReducer(state, {
      type: "ARCHIVED",
      keyId: "key-1",
      keyName: createdKey.name,
      reason: "pin failed",
    });
    expect(archived?.stage).toBe("archived");
  });

  it("retains plaintext for model discovery retry and restores the prior stage", () => {
    const failed = reduceAll([
      ...createPrefix,
      {
        type: "MODELS_FAILED",
        error: { source: "tokenne", kind: "server", message: "502", status: 502, retryable: true },
      },
    ]);
    expect(failed?.stage).toBe("failed");
    expect(retainsPlaintext(failed)).toBe(true);
    if (failed?.stage !== "failed") throw new Error("expected failed");
    expect(failed.canRetry).toBe("models");
    const retried = flowReducer(failed, { type: "RETRY_MODELS" });
    expect(retried?.stage).toBe("profile_pinned");
    expect(currentKey(retried)?.plaintext).toBe("hub-secret-llm-key");
  });

  it("retains bindings and plaintext for upstream retry", () => {
    const failed = reduceAll([
      ...createPrefix,
      { type: "MODELS_SELECTED", bindings: [{ upstreamModelId: "gpt-4o", modelId: "gpt-4o" }] },
      {
        type: "UPSTREAM_FAILED",
        error: { source: "tokenne", kind: "conflict", message: "409", status: 409, retryable: false },
      },
    ]);
    if (failed?.stage !== "failed") throw new Error("expected failed");
    expect(failed.canRetry).toBe("upstream");
    expect(failed.retained.bindings).toEqual([{ upstreamModelId: "gpt-4o", modelId: "gpt-4o" }]);
    const retried = flowReducer(failed, { type: "RETRY_UPSTREAM" });
    expect(retried?.stage).toBe("models_selected");
  });

  it("allows discarding an imported key but not a script-created key", () => {
    const imported = reduceAll([
      { type: "KEY_IMPORTED", key: importedKey, projectId: "project-1", listing: null },
    ]);
    expect(flowReducer(imported, { type: "RESET" })).toBeNull();

    const created = reduceAll(createPrefix);
    expect(() => flowReducer(created, { type: "RESET" })).toThrowError(FlowTransitionError);
  });

  it("rejects unvalidated models and duplicate system model targets", () => {
    const pinned = reduceAll(createPrefix);
    expect(() =>
      flowReducer(pinned, {
        type: "MODELS_SELECTED",
        bindings: [{ upstreamModelId: "not-in-candidates", modelId: "m" }],
      }),
    ).toThrowError(FlowTransitionError);
    expect(() =>
      flowReducer(pinned, {
        type: "MODELS_SELECTED",
        bindings: [
          { upstreamModelId: "gpt-4o", modelId: "same" },
          { upstreamModelId: "claude-3", modelId: "same" },
        ],
      }),
    ).toThrowError(FlowTransitionError);
  });

  it("rejects events out of order and empty model lists", () => {
    expect(() =>
      flowReducer(null, { type: "PROFILE_PINNED" }),
    ).toThrowError(FlowTransitionError);
    const pinned = reduceAll([
      { type: "SELECT_LISTING", listing, projectId: "project-1", modelIds: ["gpt-4o"] },
      { type: "KEY_CREATED", key: createdKey },
      { type: "PROFILE_PINNED" },
    ]);
    expect(() =>
      flowReducer(pinned, { type: "CANDIDATES_LOADED", models: [] }),
    ).toThrowError(FlowTransitionError);
  });

  it("notifies subscribers and exposes the latest state", () => {
    const store = new FlowStore();
    let updates = 0;
    const unsubscribe = store.subscribe(() => {
      updates += 1;
    });
    store.dispatch({ type: "SELECT_LISTING", listing, projectId: "p", modelIds: ["m"] });
    expect(updates).toBe(1);
    expect(store.getState()?.stage).toBe("selected");
    unsubscribe();
    store.dispatch({ type: "RESET" });
    expect(updates).toBe(1);
    expect(store.getState()).toBeNull();
  });
});
