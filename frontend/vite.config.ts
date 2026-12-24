import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// One self-contained, minified ES module (+ one CSS file) for anywidget. No
// chunks: notebook frontends load the module from a blob/data URL where
// relative chunk imports cannot be resolved.
export default defineConfig(({ mode }) => ({
  plugins: [react()],
  define: { "process.env.NODE_ENV": JSON.stringify(mode === "development" ? "development" : "production") },
  build: {
    outDir: "../python/kernelstudio/static",
    emptyOutDir: true,
    target: "es2020",
    sourcemap: false,
    cssCodeSplit: false,
    minify: mode !== "development",
    modulePreload: false,
    reportCompressedSize: true,
    // Budget (see docs/PERFORMANCE.md): index.js <= 1750 kB raw, <= 560 kB gzip.
    chunkSizeWarningLimit: 1750,
    rollupOptions: {
      input: "src/index.tsx",
      preserveEntrySignatures: "exports-only",
      output: {
        format: "es",
        entryFileNames: "index.js",
        assetFileNames: "index[extname]",
        codeSplitting: false,
      },
    },
  },
  test: { environment: "jsdom", globals: true },
}));
