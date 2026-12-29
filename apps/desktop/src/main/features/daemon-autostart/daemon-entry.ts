import {
  dataRootChildEnvironment,
  getChannelsDir,
  getDataRoot,
  getWorkspacesDir,
} from "@vykor/host-config/paths"
import { spawn } from "node:child_process"
import { app } from "electron"
import {
  daemonPidAlive,
  isWindowsDaemonServiceEnabled,
  readDaemonRegistry,
  runRegisteredDaemon,
  setHostResponseLocale,
  shouldStartManagedDaemon,
} from "@vykor/server/daemon-host"
import { resolveDesktopPluginWorkerPath } from "./plugin-worker-path"
import { createDesktopComputerPairing } from "./computer-pairing"

export type DesktopDaemonMode = "service" | "watchdog" | "on-demand"

export function resolveDesktopDaemonMode(argv: readonly string[]): DesktopDaemonMode | null {
  if (argv.includes("--daemon-service")) return "service"
  if (argv.includes("--daemon-watchdog")) return "watchdog"
  if (argv.includes("--daemon-on-demand")) return "on-demand"
  return null
}

export async function runDesktopDaemonEntry(mode: DesktopDaemonMode): Promise<void> {
  if (mode === "watchdog") {
    const registry = readDaemonRegistry()
    if (registry && daemonPidAlive(registry.pid)) return
    if (!(await shouldStartManagedDaemon())) return
    const args = [
      ...(app.isPackaged ? [] : [app.getAppPath()]),
      "--data-root",
      getDataRoot(),
      "--daemon-service",
    ]
    const child = spawn(process.execPath, args, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: dataRootChildEnvironment(),
    })
    child.unref()
    return
  }

  setHostResponseLocale(app.getPreferredSystemLanguages()[0])
  const computerPairing =
    mode === "on-demand" && process.platform === "win32" && process.arch === "x64"
      ? createDesktopComputerPairing(getDataRoot())
      : undefined
  await runRegisteredDaemon({
    version: app.getVersion(),
    launcher: "desktop",
    pluginWorker: resolveDesktopPluginWorkerPath(app.isPackaged, app.getAppPath()),
    supervised: mode === "service",
    enableDesktopBrowser: true,
    enableBrowserDeveloper: true,
    ...(computerPairing ? { computerPairing } : {}),
    ...(mode === "service" && process.platform === "win32"
      ? { shouldStart: isWindowsDaemonServiceEnabled }
      : {}),
    outsideProjectWorkspaceRoot: getWorkspacesDir(),
    channelsWorkspaceRoot: getChannelsDir(),
  })
}
