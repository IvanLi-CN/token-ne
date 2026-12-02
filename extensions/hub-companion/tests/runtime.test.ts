import { describe, expect, it } from "vitest";
import { hubSessionState, readHubSession } from "../src/userscript/runtime";

function tokenWithExp(exp: number | null): string {
  const payload = exp === null ? {} : { exp };
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `header.${encoded}.signature`;
}

function pageWith(token: string | null): Window {
  return {
    localStorage: {
      getItem: (key: string) => (key === "axonhub_access_token" ? token : null),
    },
  } as unknown as Window;
}

describe("HUB session token handling", () => {
  it("reads a valid page token into memory and reports its expiry", () => {
    const now = 1_700_000_000_000;
    const token = tokenWithExp(Math.floor(now / 1000) + 3600);
    const session = readHubSession(pageWith(token), now);
    expect(session).toEqual({ token, expiresAt: Math.floor(now / 1000) * 1000 + 3_600_000 });
    expect(hubSessionState(pageWith(token), now).status).toBe("valid");
  });

  it("treats an expired token as unusable while distinguishing it from missing", () => {
    const now = 1_700_000_000_000;
    const token = tokenWithExp(Math.floor(now / 1000) - 10);
    expect(readHubSession(pageWith(token), now)).toBeNull();
    expect(hubSessionState(pageWith(token), now)).toMatchObject({ status: "expired" });
    expect(hubSessionState(pageWith(null), now)).toMatchObject({ status: "missing" });
  });

  it("does not assume an expiry when the token is opaque or has no exp", () => {
    const now = 1_700_000_000_000;
    expect(readHubSession(pageWith("opaque-token"), now)).toEqual({
      token: "opaque-token",
      expiresAt: null,
    });
    const noExp = tokenWithExp(null);
    expect(hubSessionState(pageWith(noExp), now).status).toBe("unknown");
  });
});
