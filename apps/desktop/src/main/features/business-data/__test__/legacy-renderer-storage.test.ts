import { runInNewContext } from "node:vm"
import { afterEach, expect, it, vi } from "vitest"
import type { RuntimePaths } from "../../../core/app-context"
import { readLegacyRendererStorage } from "../legacy-renderer-storage"

const legacy = vi.hoisted(() => ({ values: {} as Record<string, string> }))
vi.mock("electron", () => ({
  BrowserWindow: class {
    webContents = {
      setWindowOpenHandler() {},
      on() {},
      async executeJavaScript(source: string) {
        return runInNewContext(source, { localStorage: legacy.values })
      },
    }
    async loadFile() {}
    destroy() {}
  },
}))
afterEach(() => { legacy.values = {} })

it("copies the old activity cursors while keeping unrelated storage private", async () => {
  legacy.values = {
    "vykor.desktop.activity.v1": JSON.stringify({
      version: 1, lastObservedCursor: 10, lastNotifiedCursor: 8, readSeqBySessionId: { saved: 5 },
    }),
    "unrelated-secret": "private",
  }
  const copied = await readLegacyRendererStorage({ indexHtml: "C:\\app\\index.html" } as RuntimePaths)
  expect(copied).toEqual({ "vykor.desktop.activity.v1": legacy.values["vykor.desktop.activity.v1"] })
  expect(copied).not.toHaveProperty("unrelated-secret")
})
