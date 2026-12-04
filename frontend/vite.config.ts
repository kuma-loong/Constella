import { defineConfig } from "vite";
import { buildVersion } from "./build-version.mjs";
import preact from "@preact/preset-vite";
import { readFileSync, writeFileSync } from "node:fs";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { resolve } from "node:path";

const editionEntry = process.env.CONSTELLA_FRONTEND_MODE === "lab" ? "lab-main.tsx" : "main.tsx";

const version = buildVersion();

export default defineConfig({
  plugins: [
    preact(),
    {
      name: "build-version",
      transformIndexHtml(html) {
        const { label, url } = version;
        return html.replace("<span data-build-version></span>", url ? `<a href="${url}">${label}</a>` : `<span>${label}</span>`);
      },
    },
    {
      name: "stream-entry",
      apply: "build",
      transformIndexHtml: {
        order: "post",
        handler(html, ctx) {
          const modules: Record<string, string> = { PerformanceChart: "performance", ProfilePage: "profile", AccountPage: "account", AdminPage: "admin" };
          for (const chunk of Object.values(ctx.bundle ?? {})) {
            if (chunk.type === "chunk" && chunk.isDynamicEntry && modules[chunk.name]) {
              html = html.replace("</head>", `<meta name="constella-module-${modules[chunk.name]}" content="/${chunk.fileName}"></head>`);
            }
          }
          const entry = html.match(/<script type="module"[^>]+src="[^"]+"[^>]*><\/script>/)?.[0];
          if (!entry) throw new Error("Missing app module entry");
          // Async modules run before EOF. Put the entry after the root it mounts into.
          return html.replace(entry, "").replace("</body>",
            entry.replace('type="module"', 'type="module" async') + "\n<!--constella-initial-reads-->\n</body>");
        },
      },
    },
    {
      name: "compress-static-assets",
      apply: "build",
      writeBundle(options, bundle) {
        for (const asset of Object.values(bundle)) {
          if (!/\.(js|css)$/.test(asset.fileName)) continue;
          const file = resolve(options.dir!, asset.fileName);
          const source = readFileSync(file);
          for (const [suffix, data] of [["br", brotliCompressSync(source)], ["gz", gzipSync(source)]] as const) {
            writeFileSync(file + "." + suffix, data);
          }
        }
      },
    },
  ],
  resolve: {
    alias: {
      "@constella-edition-entry": resolve(import.meta.dirname, "src", editionEntry),
    },
  },
  build: {
    outDir: process.env.CONSTELLA_FRONTEND_OUT_DIR || "dist",
    emptyOutDir: true,
  },
});
