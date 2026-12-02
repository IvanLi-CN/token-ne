import { readFileSync } from "node:fs";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vitest/config";
import { normalizeOrigin, renderMetadata } from "./src/userscript/metadata.ts";

const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as {
  version: string;
};
const scriptVersion = process.env.USCRIPT_VERSION?.trim() || pkg.version;

/**
 * `@connect` is fixed at build time. Self-hosters build with
 * `TOKENNE_ORIGIN=https://their-host bun run build`; the default is the
 * documentation placeholder origin, and Settings warns when the runtime origin
 * host differs because the script manager will then block token-ne requests.
 */
const configuredOrigin = process.env.TOKENNE_ORIGIN?.trim();
if (!configuredOrigin) {
  console.warn(
    "[hub-companion] TOKENNE_ORIGIN 未设置：@connect 将固定为文档示例 origin https://token-ne.example.com。发布构建必须注入真实 origin。",
  );
}
const tokenneOrigin = normalizeOrigin(configuredOrigin || "https://token-ne.example.com");
if (!tokenneOrigin) {
  throw new Error(
    `TOKENNE_ORIGIN must be an http(s) origin without path/query/hash; got: ${process.env.TOKENNE_ORIGIN}`,
  );
}

const updateUrl = process.env.USCRIPT_UPDATE_URL?.trim();

const banner = renderMetadata({
  version: scriptVersion,
  tokenneOrigin,
  ...(updateUrl ? { updateUrl, downloadUrl: process.env.USCRIPT_DOWNLOAD_URL?.trim() ?? updateUrl } : {}),
});

/** The minifier strips comments, so the metadata banner is prepended post-chunk. */
function userscriptBanner(): Plugin {
  return {
    name: "userscript-banner",
    enforce: "post",
    generateBundle(_options, bundle) {
      for (const file of Object.values(bundle)) {
        if (file.type === "chunk" && file.fileName.endsWith(".user.js")) {
          file.code = `${banner}${file.code}`;
        }
      }
    },
  };
}

export default defineConfig({
  plugins: [react(), userscriptBanner()],
  define: {
    __SCRIPT_VERSION__: JSON.stringify(scriptVersion),
    __TOKENNE_ORIGIN__: JSON.stringify(tokenneOrigin),
    "process.env.NODE_ENV": JSON.stringify("production"),
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "es2022",
    minify: "oxc",
    lib: {
      entry: "src/userscript/index.tsx",
      name: "TokenNeHubCompanion",
      formats: ["iife"],
      fileName: () => "hub-companion.user.js",
    },

  },
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
  },
});
