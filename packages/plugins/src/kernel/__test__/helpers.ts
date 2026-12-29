import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach } from "vitest";
import { validateNativePlugin } from "../../manifest/validate.js";
import type { VerifiedPackage } from "../../manifest/services.js";
import { PluginKernel, type KernelOptions } from "../dispatcher.js";
import { sample } from "./fixtures/packages.js";

export let dir: string;
export let kernel: PluginKernel;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "vykor-kernel-")); });
afterEach(async () => {
  await kernel?.close();
  await rm(dir, { recursive: true, force: true });
});

export async function read(root: string) {
  const result = await validateNativePlugin(root, { allowKernel: true });
  if (!result.plugin?.kernel) throw new Error(JSON.stringify(result));
  return result.plugin.kernel;
}

export const organizer = "example.organizer";
export const bookmarks = "example.local-bookmarks";
export const storage = "example.storage";

export async function setup(options: Partial<KernelOptions> = {}, sources: Record<string, string> = {}) {
  const plugins = await Promise.all((["storage", "bookmarks", "organizer"] as const).map(async name =>
    read(await sample(dir, name, {}, sources[name]))));
  create(plugins, options);
  kernel.grant(organizer, "bookmarks", bookmarks, "bookmarks");
  kernel.grant(bookmarks, "storage", storage, "storage");
  return plugins;
}

export function create(plugins: VerifiedPackage[], options: Partial<KernelOptions> = {}) {
  kernel = new PluginKernel({
    plugins,
    resolveMessage: (ref, grant) => grant.from === organizer && grant.to === bookmarks &&
      ["ref-1", "ref-2"].includes(ref) ? ref.replace("ref-", "resource-") : undefined,
    ...options,
  });
  return kernel;
}

export function query(id = "a") {
  return kernel.connect(id, organizer, "organizer", ["has"]).has!;
}
