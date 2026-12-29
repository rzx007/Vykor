import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function resolveCliPluginWorkerPath(moduleUrl = import.meta.url): string {
  const modulePath = fileURLToPath(moduleUrl);
  const moduleDirectory = dirname(modulePath);
  const cliRoot = basename(moduleDirectory) === "dist"
    ? dirname(moduleDirectory)
    : resolve(moduleDirectory, "../..");
  return resolve(cliRoot, "dist", "plugin-worker.mjs");
}
