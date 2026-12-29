import { dirname, resolve } from "node:path"

export function resolveDesktopPluginWorkerPath(isPackaged: boolean, appPath: string): string {
  return isPackaged
    ? resolve(dirname(appPath), "plugin-worker.mjs")
    : resolve(appPath, "out", "main", "plugin-worker.mjs")
}
