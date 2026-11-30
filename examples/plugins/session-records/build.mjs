import { buildDesktopPage } from "../build-desktop-page.mjs"

export const buildSessionRecordsArchive = () => buildDesktopPage(import.meta.url, "records")
if (import.meta.main) await buildDesktopPage(import.meta.url, "records", true)
