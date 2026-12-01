import { flushRendererBusinessData } from "./lib/business-data"
import { toast } from "./lib/toast"
import "./assets/main.css"

import { lazy, StrictMode, Suspense } from "react"
import { createRoot } from "react-dom/client"
import { AppearanceProvider } from "@renderer/components/appearance/appearance-provider"
import { TooltipProvider } from "@renderer/components/ui/tooltip"
import { applyStartupTheme } from "./apply-startup-theme"
import { watchStartupOverlay } from "./startup-overlay"
const App = lazy(() => import("./App"))
const DataRootMaintenance = lazy(() => import("./data-root-maintenance"))
const WebSessionShell = lazy(() => import("./components/desktop/shell/web-session-shell"))

if (location.hash !== "#/pet") window.desktop?.businessData.onFlushRequested(async (freeze) => {
  if (freeze) document.documentElement.inert = true
  try {
    await flushRendererBusinessData()
  } catch (error) {
    toast.error("业务草稿未保存，已停止关闭或迁移，请重试保存。 ")
    throw error
  }
}, () => { document.documentElement.inert = false })
applyStartupTheme()

async function render(): Promise<void> {
  if (location.hash === "#/legacy-storage" && location.protocol === "file:") return
  if (location.protocol === "vykor-desktop:" && location.hash !== "#/pet") {
    const marker = "vykor.desktop.file-storage-copied.v2"
    try {
      if (!localStorage.getItem(marker)) {
        const values = await window.desktop.sessions.legacyRendererStorage()
        for (const [key, value] of Object.entries(values))
          if (localStorage.getItem(key) === null) localStorage.setItem(key, value)
        applyStartupTheme()
        localStorage.setItem(marker, "true")
      }
    } catch {
      toast.error("旧页面存储读取失败，下次启动时会重试。")
    }
  }
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <Suspense>
        {!window.desktop ? <TooltipProvider><WebSessionShell /></TooltipProvider>
          : window.desktop.dataRootMaintenance ? <DataRootMaintenance />
          : <AppearanceProvider><TooltipProvider><App /></TooltipProvider></AppearanceProvider>}
      </Suspense>
    </StrictMode>
  )
}

watchStartupOverlay()
void render()
