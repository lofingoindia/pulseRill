import { readFileSync } from "node:fs";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

// The in-product install snippet names the SDK archive this checkout packs.
const sdk = JSON.parse(
  readFileSync(new URL("../sdk/package.json", import.meta.url), "utf8"),
) as { version: string };

// The theme boot script must run before the first paint, which a module
// script can't. The CSP forbids inline scripts, so it ships as its own
// same-origin, hashed file under /assets (the only static path the console
// server serves) with a classic <script> at the top of <head>. The Latin
// font subset is preloaded so text doesn't swap fonts after first paint.
function headAssets(): Plugin {
  const bootSource = "src/app/theme-boot.js";
  let building = false;
  return {
    name: "pulserill-head-assets",
    configResolved(config) {
      building = config.command === "build";
    },
    buildStart() {
      if (!building) return;
      this.emitFile({
        type: "asset",
        name: "theme-boot.js",
        source: readFileSync(bootSource, "utf8"),
      });
    },
    transformIndexHtml: {
      order: "post",
      handler(_html, context) {
        const bundle = context.bundle;
        const boot = bundle
          ? Object.values(bundle).find(
              (chunk) =>
                chunk.type === "asset" && chunk.names.includes("theme-boot.js"),
            )?.fileName
          : bootSource;
        const font = bundle
          ? Object.values(bundle).find(
              (chunk) =>
                chunk.type === "asset" &&
                chunk.names.includes("InterVariable-latin.woff2"),
            )?.fileName
          : undefined;
        if (bundle && !boot) throw new Error("theme-boot.js was not emitted");
        return [
          {
            tag: "script",
            attrs: { src: `/${boot}` },
            injectTo: "head-prepend",
          },
          ...(font
            ? [
                {
                  tag: "link",
                  attrs: {
                    rel: "preload",
                    href: `/${font}`,
                    as: "font",
                    type: "font/woff2",
                    crossorigin: "",
                  },
                  injectTo: "head" as const,
                },
              ]
            : []),
        ];
      },
    },
  };
}

export default defineConfig({
  plugins: [react(), headAssets()],
  define: { __PULSERILL_SDK_VERSION__: JSON.stringify(sdk.version) },
  server: {
    host: "127.0.0.1",
    port: 4188,
    strictPort: true,
    proxy: { "/console": "http://127.0.0.1:4187" },
  },
  build: {
    target: "es2022",
    sourcemap: false,
    // dist/.vite/license.md: the notices of the bundled libraries.
    license: true,
    chunkSizeWarningLimit: 250,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            // One file for all icons instead of one request for each.
            { name: "icons", test: /node_modules[\\/]lucide-react[\\/]/ },
            {
              name: "react-runtime",
              test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/,
              priority: 20,
            },
            {
              name: "router",
              test: /node_modules[\\/]react-router(?:-dom)?[\\/]/,
              priority: 10,
            },
          ],
        },
      },
    },
  },
});
