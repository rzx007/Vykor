import { resolve } from "node:path"
import { defineConfig } from "electron-vite"
import production from "../../electron.vite.config"

// Build the actual application entries. Document-preview and Office assets are separate products of the release build.
const output = resolve("out/desktop-extensions")
export default defineConfig({
  main: { ...production.main, plugins: (production.main?.plugins ?? []).filter(plugin =>
    !(plugin && typeof plugin === "object" && "name" in plugin && ["build-document-preview", "copy-runtime-resources"].includes(plugin.name))),
    build: { ...production.main?.build, outDir: resolve(output, "main") } },
  preload: { ...production.preload, build: { ...production.preload?.build, outDir: resolve(output, "preload") } },
  renderer: { ...production.renderer, build: { ...production.renderer?.build, outDir: resolve(output, "renderer"), reportCompressedSize: false } },
})
