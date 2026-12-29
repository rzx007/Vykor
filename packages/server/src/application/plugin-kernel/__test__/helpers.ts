import { preparePluginPublication } from "../../plugins/plugin-publication.js";
import { mkdir, readFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, vi } from "vitest";
import { SessionStore } from "@vykor/services";
import { DaemonApplication, type DaemonApplicationOptions } from "../../daemon-application.js";
import { createDefaultPluginService } from "../../default-services/extensions/plugin-service.js";

const root = fileURLToPath(new URL("../../../../../../", import.meta.url));
const { build } = createRequire(join(root, "apps/desktop/package.json"))("esbuild");
export const books = "example.local-bookmarks", trail = "example.trajectory", crane = "example.crane";
export const settings = { model: "test", apiFormat: "openai" as const, maxTurns: 0,
  permission: { mode: "default" as const }, plugins: { enabled: true }, memory: { enabled: false } };
export const storage = (from = books) => ({
  from, alias: "storage", to: "vykor.storage", service: "storage", methods: ["has"], resource: "ownStorage",
} as const);
export const binding = (from = trail, to = books) => ({
  from, alias: "bookmarks", to, service: "bookmarks", methods: ["has"], resource: "visibleMessage",
} as const);

export let dir: string, app: DaemonApplication;
export let host: NonNullable<DaemonApplication["pluginKernel"]>;
export let plugins: ReturnType<typeof createDefaultPluginService>;
export const boot = async (options: Partial<NonNullable<DaemonApplicationOptions["pluginKernel"]>> = {}) => {
  app = new DaemonApplication({
    settings, store: new SessionStore({ path: join(process.env.VYKOR_CONFIG_DIR!, "store.db") }),
    ownsStore: true, log: () => {},
    pluginKernel: { worker: join(dir, "worker.mjs"), account: "primary", ownsSession: () => true, pageBridge: () => true, ...options },
  });
  await app.ready();
  host = app.pluginKernel!;
  plugins = createDefaultPluginService({ current: settings }, { pageBridge: options.pageBridge ?? (() => true) });
};

export function useDaemon() {
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "kernel-"));
    vi.stubEnv("VYKOR_CONFIG_DIR", join(dir, "data"));
    settings.plugins.enabled = true;
    await build({
      entryPoints: [join(root, "packages/plugins/src/kernel/worker-entry.mjs")],
      platform: "node", bundle: true, format: "esm", outfile: join(dir, "worker.mjs"),
    });
    await boot();
  });
  afterEach(async () => {
    await app?.close();
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  });
}

export function messages() {
  const sessionId = app.commands.createSession({ cwd: dir, model: "test" }).id;
  const make = () => ({ sessionId, messageId: app.store.conversations.createMessage({ sessionId, role: "assistant" }).id });
  return { saved: make(), absent: make() };
}
export const contract = { contract: "example.bookmarks@1", schema: "./contract.json" };
export const provider = {
  dataVersion: 1,
  provides: { bookmarks: contract },
  inject: { storage: "vykor.storage@1" },
};
export const consumer = {
  provides: { organizer: { contract: "example.organizer@1", schema: "./entry.json" } },
  inject: { bookmarks: { ...contract, methods: ["has"] } },
};
export async function sample(id: string, service: object = id === trail || id === crane ? consumer : provider,
  code?: string, version = "1.0.0", folder = id) {
  const source = join(dir, folder);
  await mkdir(join(source, ".vykor-plugin"), { recursive: true });
  await writeFile(join(source, ".vykor-plugin/plugin.json"), JSON.stringify({
    schemaVersion: 3, id, name: id.split(".")[1], version, service: { entry: "./service.mjs", ...service },
  }));
  for (const [file, message] of [["contract", "visibleMessage"], ["entry", "string"]]) {
    await writeFile(join(source, file + ".json"), JSON.stringify({ methods: { has: { input: { message }, output: "boolean" } } }));
  }
  const kind = service === consumer ? "organizer" : "bookmarks";
  await writeFile(join(source, "service.mjs"), code ?? await readFile(join(root, "packages/plugins/src/kernel/__test__/fixtures", kind + ".mjs")));
  return source;
}
export const prepareInstall: import("@vykor/plugins").PreparePluginPublication = (...args) => preparePluginPublication(app.pluginInstallLifecycle, "install")(...args);
export async function install(sourcePath: string, allowSourceChange = false) {
  const input = { cwd: dir, sourcePath };
  const preview = await plugins.previewLocal!(input);
  return plugins.installLocal!({ ...input, expectedSourceDigest: preview.sourceDigest, scope: "user",
    approvedPermissions: preview.requestedPermissions, allowSourceChange, beforePublish: prepareInstall });
}
export async function setup() {
  for (const id of [books, trail, crane]) await install(await sample(id));
  await host.approve(storage());
  await host.approve(binding());
  await host.approve(binding(crane));
  const pair = messages();
  const record = host.storageLocation(books, pair.saved);
  await mkdir(join(record, ".."), { recursive: true });
  await writeFile(record, "saved");
  return pair;
}
export const open = (id = trail) => host.open(id, "bookmarks", "organizer");
export function enabled(id: string, value: boolean) {
  return plugins.setEnabled({ id, enabled: value, cwd: dir, beforePublish: preparePluginPublication(app.pluginInstallLifecycle, value ? "enable" : "disable") });
}
