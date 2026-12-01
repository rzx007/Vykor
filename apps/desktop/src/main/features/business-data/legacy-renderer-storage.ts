import { BrowserWindow } from "electron"
import type { RuntimePaths } from "../../core/app-context"

/** Use Chromium to read the old file document's storage in the same profile. */
export async function readLegacyRendererStorage(
  paths: RuntimePaths
): Promise<Record<string, string>> {
  if (paths.rendererUrl) return {}
  const legacy = new BrowserWindow({
    show: false,
    webPreferences: { sandbox: true, contextIsolation: true },
  })
  try {
    legacy.webContents.setWindowOpenHandler(() => ({ action: "deny" }))
    legacy.webContents.on("will-navigate", (event) => event.preventDefault())
    await legacy.loadFile(paths.indexHtml, { hash: "/legacy-storage" })
    return await legacy.webContents.executeJavaScript(`Object.fromEntries(
      Object.entries(localStorage).filter(([key]) =>
        ["vykor.desktop.composer-recovery.v1", "vykor.desktop.note-recovery-v1",
          "vykor.desktop.note-recovery-v1:quick", "vykor.desktop.active-session.v1", "vykor.desktop.activity.v1",
          "vykor-desktop-appearance-v1", "vykor.desktop.shortcut-overrides-v1",
          "vykor.desktop.sidebar-section-expansion", "vykor.desktop.workspace-sidebar-width-px"].includes(key)
        || /^vykor-image-annotations-v1:[a-f0-9]{64}$/.test(key))
    )`)
  } finally {
    legacy.destroy()
  }
}
