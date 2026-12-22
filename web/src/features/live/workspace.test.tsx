// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import type { LiveTopicSpec } from "./contract";
import { useLiveParams } from "./params";
import { resetLiveTransport, setLiveTransport } from "./transport";
import { LiveWorkspace } from "./workspace";

afterEach(() => {
  cleanup();
  resetLiveTransport();
});

function Controls() {
  const params = useLiveParams();
  return (
    <button
      type="button"
      onClick={() => {
        params.setPersistentSort("tokens");
        params.setPersistentLimit(50);
      }}
    >
      change
    </button>
  );
}

function renderWorkspace(path: string) {
  let topics: LiveTopicSpec[] = [];
  setLiveTransport((options) => {
    topics = [...options.topics];
    return { close() {} };
  });
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route element={<LiveWorkspace />}>
          <Route path="/live/sessions" element={<Controls />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
  return () => topics;
}

describe("live workspace session topic params", () => {
  it("maps URL session sorts and persistent limits into live.sessions", async () => {
    const topics = renderWorkspace("/live/sessions?sessions_sort=tokens");
    await waitFor(() => {
      expect(topics().find((topic) => topic.name === "live.sessions")?.params).toEqual({
        limit: 20,
        sort: "tokens",
      });
    });
    screen.getByRole("button", { name: "change" }).click();
    await waitFor(() => {
      expect(topics().find((topic) => topic.name === "live.sessions")?.params).toEqual({
        limit: 50,
        sort: "tokens",
      });
    });
  });

  it("falls back an unknown sessions_sort to the default last_activity mapping", async () => {
    const topics = renderWorkspace("/live/sessions?sessions_sort=bogus");
    await waitFor(() => {
      expect(topics().find((topic) => topic.name === "live.sessions")?.params).toEqual({
        limit: 20,
        sort: "last_activity",
      });
    });
  });
});
