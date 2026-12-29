import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const bookmarks = { contract: "example.bookmarks@1", schema: "./contracts/bookmarks.json" };
export const query = { ...bookmarks, methods: ["has"] };
export const contract = { methods: { has: { input: { message: "visibleMessage" }, output: "boolean" } } };
const storage = { contract: "example.storage@1", schema: "./contracts/storage.json" };
export const services = {
  storage: { provides: { storage } },
  bookmarks: {
    inject: { storage: { ...storage, methods: ["has"] } },
    provides: { bookmarks },
  },
  organizer: {
    inject: { bookmarks: query },
    provides: { organizer: { contract: "example.organizer@1", schema: "./contracts/organizer.json" } },
  },
};

export async function sample(dir: string, name: keyof typeof services, overrides = {}, source?: string) {
  const root = join(dir, name);
  await mkdir(join(root, ".vykor-plugin"), { recursive: true });
  await mkdir(join(root, "contracts"), { recursive: true });
  const manifest = {
    schemaVersion: 3,
    id: name === "bookmarks" ? "example.local-bookmarks" : "example." + name,
    name: name === "bookmarks" ? "local-bookmarks" : name,
    version: "1.0.0",
    service: { entry: "./service.mjs", activation: "lazy", ...services[name] },
    ...overrides,
  };
  await writeFile(join(root, ".vykor-plugin/plugin.json"), JSON.stringify(manifest));
  if (name !== "organizer") await writeFile(join(root, storage.schema), JSON.stringify({
    methods: { has: { input: { key: "string" }, output: "boolean" } },
  }));
  if (name !== "storage") await writeFile(join(root, bookmarks.schema), JSON.stringify(contract));
  if (name === "organizer") await writeFile(join(root, "contracts/organizer.json"), JSON.stringify({
    methods: { has: { input: { message: "string" }, output: "boolean" } },
  }));
  const entry = join(root, "service.mjs");
  if (source !== undefined) await writeFile(entry, source);
  else await copyFile(new URL("./" + name + ".mjs", import.meta.url), entry);
  return root;
}
