import { prepareInstall } from "./helpers.js";
import { writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { app, dir, enabled, host, install, plugins, sample, useDaemon } from "./helpers.js";

useDaemon();
const point = "example.knowledge.parsers@1";
const owner = "example.knowledge";
const parser = { contract: "example.parser@1", schema: "./parse.json" };
const file = { contract: "example.file@1", schema: "./file.json" };
const listing = { contract: "example.list@1", schema: "./list.json" };
const inject = { ...parser, methods: ["parse"], optional: true };
const definition = { fields: { format: "string" }, uniqueBy: "format", service: parser };
const contributes = (format: string) => ({ [point]: [{ owner, id: "reader", service: "reader", data: { format } }] });

async function pack(id: string, service: object, code: string, extra = {}) {
  const root = await sample(id, service, code);
  const path = join(root, ".vykor-plugin/plugin.json");
  await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, "utf8")), ...extra }));
  const method = (name: string, input = {}) => JSON.stringify({ methods: { [name]: { input, output: "string" } } });
  await writeFile(join(root, "parse.json"), method("parse"));
  await writeFile(join(root, "file.json"), method("read"));
  await writeFile(join(root, "list.json"), method("get", { select: "string" }));
  return root;
}
async function add(name: string, format: string) {
  await install(await pack("example." + name, { provides: { reader: parser },
    inject: { file: { ...file, methods: ["read"], optional: true } } }, `
      export function activate(ctx) {
        try { ctx.extensions.watch("${point}", () => {}); throw Error("not the owner") }
        catch (e) { if (e.code !== "forbidden") throw e }
        ctx.provide("reader", { async parse() {
          if (!ctx.deps.file) return "denied"
          return ctx.deps.file.read({})
        } })
      }`, { contributes: contributes(format) }));
}

it("delivers verified third-party contributions, resolves conflicts and keeps file authority separate", async () => {
  const source = await pack("example.files", { provides: { file } }, `
    import { readFile } from "node:fs/promises"
    export function activate(ctx) {
      ctx.provide("file", { read: () => readFile(new URL("./selected.txt", import.meta.url), "utf8") })
    }`);
  await writeFile(join(source, "selected.txt"), "only this file");
  await install(source);
  await install(await pack(owner, { provides: { list: listing }, inject: { pdf: inject, word: inject,
    storage: "vykor.storage@1" } }, `
    export function activate(ctx) {
      let items
      const off = ctx.extensions.watch("${point}", snapshot => { items = snapshot })
      ctx.onDispose(() => { off(); off() })
      ctx.provide("list", { get({ select }) {
        if (!select) return JSON.stringify(items)
        const entry = items.find(item => !item.conflict && item.data.format === select)
        if (!entry?.dependency) return "unbound"
        return ctx.deps[entry.dependency].parse({})
      } })
    }`, { extensionPoints: { [point]: definition } }));
  await host.approve({ from: owner, alias: "storage", to: "vykor.storage", service: "storage", methods: ["has"], resource: "ownStorage" });
  const client = host.open(owner, "storage", "list");
  const query = (select = "") => client.methods.get!({ select });
  const items = async () => JSON.parse(await query() as string);
  expect(await items()).toEqual([]);
  await add("pdf", "pdf");
  expect(await items()).toMatchObject([{ pluginId: "example.pdf", service: "reader", data: { format: "pdf" } }]);
  expect(await query("pdf")).toBe("unbound");
  await install(await pack("example.wrong", { provides: { reader: file } }, "", { contributes: contributes("pdf") }));
  await install(await pack("example.extra", { provides: { reader: parser } }, "", {
    contributes: { [point]: [{ ...contributes("pdf")[point]![0], data: { format: "pdf", other: "extra" } }] },
  }));
  expect(await items()).toHaveLength(1);
  await add("word", "docx");
  for (const alias of ["pdf", "word"]) await host.approve({ from: owner, alias, to: "example." + alias,
    service: "reader", methods: ["parse"], resource: "data" });
  await host.approve({ from: "example.pdf", alias: "file", to: "example.files", service: "file", methods: ["read"], resource: "data" });
  expect(await query("pdf")).toBe("only this file");
  expect(await query("docx")).toBe("denied");
  await add("duplicate", "pdf");
  expect((await items()).filter((item: { conflict: boolean }) => item.conflict)).toHaveLength(2);
  expect(await query("pdf")).toBe("unbound");
  await enabled("example.duplicate", false);
  expect(await query("pdf")).toBe("only this file");
  await host.revoke("example.pdf", "file");
  expect(await query("pdf")).toBe("denied");
  await plugins.uninstall({ id: "example.word", cwd: dir, beforePublish: prepareInstall });
  expect(await items()).toMatchObject([{ pluginId: "example.pdf" }]);
  client.close();
  await enabled(owner, false);
  await vi.waitFor(() => expect(host.stats().subscriptions).toBe(0));
}, 120_000);
