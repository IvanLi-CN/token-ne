import { describe, expect, it } from "vitest";
import {
  connectHost,
  HUB_TOKEN_STORAGE_KEY,
  MATCHES,
  normalizeOrigin,
  renderMetadata,
  STORAGE_KEYS,
} from "../src/userscript/metadata";

describe("userscript metadata", () => {
  const metadata = renderMetadata({
    version: "0.1.0",
    tokenneOrigin: "https://token.example.com",
  });

  it("pins the HUB match, @connect host and minimal grants", () => {
    expect(MATCHES).toEqual(["https://hub.linux.do/*"]);
    expect(metadata).toContain("// @match        https://hub.linux.do/*");
    expect(metadata).toContain("// @connect      token.example.com");
    expect(metadata).not.toMatch(/\/\/ @connect\s+\*/);
    expect(metadata).toContain(`// @version      ${"0.1.0"}`);
    expect(metadata).toContain("// @run-at       document-idle");
    expect(metadata).toContain("// @noframes");
    for (const grant of ["GM_xmlhttpRequest", "GM_setValue", "GM_getValue", "GM_addElement"]) {
      expect(metadata).toContain(`// @grant        ${grant}`);
    }
    expect(metadata).not.toContain("GM_cookie");
    expect(metadata).not.toContain("GM_download");
    expect(metadata).not.toContain("GM_webRequest");
    expect(metadata).not.toContain("unsafe-eval");
  });

  it("rejects origins that would widen @connect or break the request target", () => {
    expect(() =>
      renderMetadata({ version: "0.1.0", tokenneOrigin: "https://token.example.com/path" }),
    ).toThrowError(/origin/);
    expect(normalizeOrigin("https://token.example.com/")).toBe("https://token.example.com");
    expect(normalizeOrigin("http://127.0.0.1:8080")).toBe("http://127.0.0.1:8080");
    expect(normalizeOrigin("javascript:alert(1)")).toBeNull();
    expect(normalizeOrigin("https://user:pass@token.example.com")).toBeNull();
    expect(() => connectHost("not a url")).toThrowError(/origin/);
  });

  it("keeps the HUB session token out of GM storage keys", () => {
    const storageValues = Object.values(STORAGE_KEYS);
    expect(storageValues).not.toContain(HUB_TOKEN_STORAGE_KEY);
    expect(storageValues.every((key) => key.startsWith("hubCompanion."))).toBe(true);
    expect(new Set(storageValues).size).toBe(storageValues.length);
  });
});
