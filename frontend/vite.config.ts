import { defineConfig } from "vite";
import preact from "@preact/preset-vite";
import { readFileSync, writeFileSync } from "node:fs";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { resolve } from "node:path";

const editionEntry = process.env.CONSTELLA_FRONTEND_MODE === "lab" ? "lab-main.tsx" : "main.tsx";

export default defineConfig({
  plugins: [
    preact(),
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
