import { buildDesktopPage } from "../build-desktop-page.mjs"

export const buildSessionTrajectoryArchive = () => buildDesktopPage(import.meta.url, "trajectory")
if (import.meta.main) await buildDesktopPage(import.meta.url, "trajectory", true)
