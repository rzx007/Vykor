import { cp, copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { expect, it } from "vitest";
import { assertCompatible } from "../../manifest/services.js";
import { create, dir, read } from "./helpers.js";

const root = fileURLToPath(new URL("../../../../../", import.meta.url));
const provider = join(root, "skills/create-plugin/templates/review-services/review");
const menu = join(root, "skills/create-plugin/templates/review-services/review-menu");

it("separates grants for equal shapes, rejects drift and uses the explicitly bound provider", async () => {
  const local = await read(provider);
  const books = await read(join(root, "examples/plugins/message-actions/bookmarks"));
  const page = await read(menu);
  const need = page.views.review!.inject.review!;
  expect(need.fingerprint).toBe(books.service!.provides.bookmarks!.fingerprint);
  expect(() => assertCompatible(need, books.service!.provides.bookmarks!)).toThrow("incompatible");
  const copy = join(dir, "second");
  await cp(provider, copy, { recursive: true });
  const shape = join(copy, "contract.json");
  await writeFile(shape, JSON.stringify({ methods: { has: { input: { message: "visibleMessage" }, output: { ok: "boolean" } } } }));
  const drift = await read(copy);
  expect(() => assertCompatible(need, drift.service!.provides.review!)).toThrow("incompatible");
  await cp(join(provider, "contract.json"), shape);
  const service = { entry: "./service.mjs", provides: { review: local.manifest.service!.provides!.review! } };
  const manifest = { ...local.manifest, service, id: "other.review" };
  await writeFile(join(copy, "service.mjs"), 'export function activate(ctx) { ctx.provide("review", { has: () => true }) }');
  await writeFile(join(copy, ".vykor-plugin/plugin.json"), JSON.stringify(manifest));
  const second = await read(copy);
  const callerRoot = join(dir, "caller");
  await cp(copy, callerRoot, { recursive: true });
  await writeFile(join(callerRoot, ".vykor-plugin/plugin.json"), JSON.stringify({ ...manifest, id: "test.caller", service: { ...service, inject: {
    review: { ...service.provides.review, methods: ["has"] },
  } } }));
  const caller = await read(callerRoot);
  const kernel = create([books, local, second, caller]);
  await expect(kernel.start("test.caller")).rejects.toMatchObject({ code: "forbidden" });
  expect(() => kernel.grant("test.caller", "review", books.manifest.id, "bookmarks")).toThrow("incompatible");
  kernel.grant("test.caller", "review", second.manifest.id, "review");
  await kernel.start("test.caller");
  expect(kernel.status(second.manifest.id)?.ready).toBe(true);
  expect(kernel.status(local.manifest.id)).toBeUndefined();
});

it("generates optional consumer and provider types without installing a runtime", async () => {
  for (const [name, source] of [["provider", provider], ["menu", menu]] as const) {
    const file = join(dir, name + ".d.ts");
    execFileSync(process.execPath, [join(root, "skills/create-plugin/scripts/plugin-types.mjs"), source, file]);
  }
  const test = join(dir, "usage.ts");
  await writeFile(test, `
    import type { Views } from "./menu";
    import type { Backend } from "./provider";
    declare const ctx: Views["review"];
    declare const backend: Backend;
    ctx.activation.subscribe(({ message, signal }) => {
      const value: Promise<boolean> = ctx.deps.review!.has({ message }, { signal });
      // @ts-expect-error A session ID cannot stand in for an activation.
      ctx.deps.review!.has({ message: "session-id" });
    });
    backend.provide("review", { has({ message }, { signal }) {
      // @ts-expect-error This is a resource key, not a page reference.
      ctx.deps.review!.has({ message });
      return backend.deps.storage.has({ key: message }, { signal });
    } });
  `);
  execFileSync(process.execPath, [createRequire(import.meta.url).resolve("typescript/bin/tsc"),
    "--strict", "--noEmit", "--skipLibCheck", "--target", "es2022", test], { cwd: dir });
}, 60_000);

it("generates the built-in model and assistant dependency types", async () => {
  const plugin = join(dir, "ai-client");
  await writeFile(join(dir, "ai-client-manifest.json"), JSON.stringify({
    schemaVersion: 3,
    id: "example.ai-client",
    name: "ai-client",
    version: "1.0.0",
    service: { entry: "./service.mjs", inject: {
      model: "vykor.model@1?",
      assistant: "vykor.assistant@1",
    } },
  }));
  await mkdir(join(plugin, ".vykor-plugin"), { recursive: true });
  await copyFile(join(dir, "ai-client-manifest.json"), join(plugin, ".vykor-plugin", "plugin.json"));
  const declarations = join(dir, "ai-client.d.ts");
  execFileSync(process.execPath, [join(root, "skills/create-plugin/scripts/plugin-types.mjs"), plugin, declarations]);
  const usage = join(dir, "ai-client-usage.ts");
  await writeFile(usage, `
    import type { Backend } from "./ai-client";
    declare const backend: Backend;
    const optionalModel = backend.deps.model;
    if (optionalModel) {
      const generated: Promise<string> = optionalModel.generate({ instruction: "polish", input: "draft" });
      void generated;
    }
    const answer: Promise<string> = backend.deps.assistant.ask({ thread: "t", context: "prior", input: "next" });
    const reset: Promise<boolean> = backend.deps.assistant.reset({ thread: "t" });
    // @ts-expect-error The assistant call accepts a new input, not an instruction field.
    backend.deps.assistant.ask({ thread: "t", context: "prior", instruction: "duplicate" });
    void answer; void reset;
  `);
  execFileSync(process.execPath, [createRequire(import.meta.url).resolve("typescript/bin/tsc"),
    "--strict", "--noEmit", "--skipLibCheck", "--target", "es2022", usage], { cwd: dir });
}, 60_000);
