import { describe, expect, it } from "vitest";
import { CompanionError, sanitizeMessage, toCompanionError } from "../src/core/errors";

describe("error classification and redaction", () => {
  it("marks transport/server failures retryable but not auth/validation failures", () => {
    expect(new CompanionError("tokenne", "network", "boom").retryable).toBe(true);
    expect(new CompanionError("tokenne", "server", "boom").retryable).toBe(true);
    expect(new CompanionError("tokenne", "auth", "boom").retryable).toBe(false);
    expect(new CompanionError("hub", "schema", "boom").retryable).toBe(false);
  });

  it("maps native timeouts to a retryable timeout error", () => {
    const abort = new Error("The operation was aborted");
    abort.name = "AbortError";
    expect(toCompanionError(abort, "hub")).toMatchObject({ kind: "timeout", retryable: true });
  });

  it("redacts token-shaped strings and bounds message length", () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJleHAiOjE3fQ.c2lnbmF0dXJlLXNpZw";
    const message = sanitizeMessage(`failed for ${jwt} with Bearer abcdefghijklmnop and sk_abcdefghijklmnop`);
    expect(message).not.toContain(jwt);
    expect(message).toContain("Bearer [redacted]");
    expect(message).toContain("[redacted-key]");

    const long = sanitizeMessage("x".repeat(500));
    expect(long.length).toBeLessThanOrEqual(400);
  });
});
