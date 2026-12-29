import { resolve } from "node:path"
import { describe, expect, it } from "vitest"

import { resolveDesktopPluginWorkerPath } from "../plugin-worker-path"

describe("desktop plugin worker path", () => {
  it("uses the bundled main output during development", () => {
    expect(resolveDesktopPluginWorkerPath(false, "D:/checkout/apps/desktop")).toBe(
      resolve("D:/checkout/apps/desktop/out/main/plugin-worker.mjs")
    )
  })

  it("uses the extra resource beside app.asar in packaged builds", () => {
    expect(resolveDesktopPluginWorkerPath(true, "D:/app/resources/app.asar")).toBe(
      resolve("D:/app/resources/plugin-worker.mjs")
    )
  })
})
