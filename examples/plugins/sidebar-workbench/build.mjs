import { buildDesktopPage } from "../build-desktop-page.mjs"

export const buildWorkbenchArchive = () => buildDesktopPage(import.meta.url, "workbench")
if (import.meta.main) await buildDesktopPage(import.meta.url, "workbench", true)
