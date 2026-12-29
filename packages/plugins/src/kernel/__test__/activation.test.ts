import { expect, it } from "vitest";
import { localRuntime } from "../context.js";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { bookmarks, create, dir, kernel, organizer, query, read, setup, storage } from "./helpers.js";
import { query as dependency, sample, services } from "./fixtures/packages.js";

it("shares one start among ten callers and cancels only the first waiter", async () => {
  const starts: string[] = [];
  await setup({ onStart: id => starts.push(id) });
  const has = query();
  const first = new AbortController();
  const calls = Array.from({ length: 10 }, (_, i) =>
    has({ message: i % 2 ? "ref-1" : "ref-2" }, { signal: i === 0 ? first.signal : undefined }));
  first.abort();
  await expect(calls.shift()).rejects.toMatchObject({ code: "cancelled" });
  expect(await Promise.all(calls)).toEqual([true, false, true, false, true, false, true, false, true]);
  expect(starts).toEqual([storage, bookmarks, organizer]);
  expect(kernel.stats()).toMatchObject({ services: 3, requests: 0, subscriptions: 1 });
  await expect(has({ message: "resource-1" })).rejects.toMatchObject({ code: "forbidden" });
  await expect(has({ message: "ref-1", caller: "forged" })).rejects.toMatchObject({ code: "invalid" });
  await expect(has(new (class { message = "ref-1"; })())).rejects.toMatchObject({ code: "invalid" });
  await expect(has({ message: "x".repeat(70000) })).rejects.toMatchObject({ code: "invalid" });
  await kernel.close();
  expect(kernel.stats()).toMatchObject({ services: 0, requests: 0, subscriptions: 0 });
});

it("rolls back an invalid second registration, including newly started dependencies", async () => {
  const file = join(dir, "trace");
  const root = await sample(dir, "organizer", { service: {
    ...services.organizer, entry: "./service.mjs",
    provides: { ...services.organizer.provides, other: services.organizer.provides.organizer },
  } }, `
    import { appendFile } from "node:fs/promises";
    export function activate(ctx) {
      ctx.onDispose(() => appendFile(${JSON.stringify(file)}, "done"));
      ctx.services.watch("bookmarks", () => {});
      ctx.provide("organizer", { has: () => true });
      ctx.provide("other", { wrong() {} });
    }`);
  create(await Promise.all([read(root), read(await sample(dir, "bookmarks")), read(await sample(dir, "storage"))]));
  kernel.grant(organizer, "bookmarks", bookmarks, "bookmarks");
  kernel.grant(bookmarks, "storage", storage, "storage");
  const has = query();
  const results = await Promise.allSettled([has({ message: "ref-1" }), has({ message: "ref-1" })]);
  for (const result of results) expect(result).toMatchObject({ status: "rejected", reason: { code: "invalid" } });
  expect(await readFile(file, "utf8")).toBe("done");
  expect(kernel.stats()).toMatchObject({ services: 0, subscriptions: 0, requests: 0 });
});

it("distinguishes missing, unapproved and optional dependencies and rejects undeclared access", async () => {
  const root = await sample(dir, "organizer");
  const a = await read(root);
  create([a]);
  await expect(query()({ message: "ref-1" })).rejects.toMatchObject({ code: "unavailable" });
  await kernel.close();
  create([a, await read(await sample(dir, "bookmarks"))]);
  await expect(query()({ message: "ref-1" })).rejects.toMatchObject({ code: "forbidden" });
  await kernel.close();
  create([await read(await sample(dir, "organizer", { service: {
    ...services.organizer, entry: "./service.mjs", inject: { bookmarks: { ...dependency, optional: true } },
  } }, `export function activate(ctx) {
    ctx.provide("organizer", { has: () => ctx.deps.bookmarks === undefined && !ctx.deps.storage });
  }`))]);
  await expect(query()({ message: "ref-1" })).resolves.toBe(true);
});

it.each([false, true])("diagnoses full startup cycles, including optional calls (%s)", async optional => {
  const service = { entry: "./service.mjs", ...services.organizer,
    inject: { self: { ...services.organizer.provides.organizer, methods: ["has"], optional } } };
  const source = `export async function activate(ctx) {
    await ctx.deps.self.has({ message: "ref-1" });
    ctx.provide("organizer", { has: () => true });
  }`;
  create([await read(await sample(dir, "organizer", { service }, source)),
    await read(await sample(join(dir, "second"), "organizer", { id: "other.plugin", service }, source))]);
  kernel.grant(organizer, "self", "other.plugin", "organizer");
  kernel.grant("other.plugin", "self", organizer, "organizer");
  await expect(query()({ message: "ref-1" })).rejects.toThrow(/example.organizer -> other.plugin -> example.organizer/);
  expect(kernel.stats().services).toBe(0);
});

it("stops consumers first, awaits reverse cleanup through errors and invalidates captured functions", async () => {
  const file = join(dir, "order");
  const sources = Object.fromEntries(await Promise.all(["storage", "bookmarks", "organizer"].map(async name => [
    name, 'import { appendFile } from "node:fs/promises";\n' +
      (await readFile(new URL("./fixtures/" + name + ".mjs", import.meta.url), "utf8"))
        .replace("activate(ctx) {", `activate(ctx) {
          const log = s => appendFile(${JSON.stringify(file)}, s);
          ctx.onDispose(() => log(ctx.signal.aborted ? "${name};" : "bad;"));
          ctx.onDispose(async () => { await log("2"); throw new Error("private"); });
          ctx.onDispose(async () => { await new Promise(r => setTimeout(r, 15)); await log("3"); });`),
  ])));
  await setup({}, sources);
  const old = query();
  await old({ message: "ref-1" });
  await kernel.stop(storage);
  expect(await readFile(file, "utf8")).toBe("32organizer;32bookmarks;32storage;");
  expect(kernel.stats()).toMatchObject({ services: 0, subscriptions: 0, cleanupErrors: 3 });
  await expect(query("b")({ message: "ref-1" })).resolves.toBe(true);
  await expect(old({ message: "ref-1" })).rejects.toMatchObject({ code: "unavailable" });
});

it("checks the package digest again before import and validates result data", async () => {
  const [s] = await setup();
  await writeFile(join(s!.root, "service.mjs"), "throw new Error('secret')");
  await expect(query()({ message: "ref-1" })).rejects.toMatchObject({ code: "incompatible" });
  await kernel.close();
  await setup({}, { storage: "export function activate(ctx) { ctx.provide('storage', { has: () => ({}) }); }" });
  await expect(query()({ message: "ref-1" })).rejects.toMatchObject({ code: "invalid" });
});

it("updates optional dependencies before notifying and never revives a saved method", async () => {
  const service = { entry: "./service.mjs", ...services.organizer, inject: { bookmarks: { ...dependency, optional: true } } };
  const root = await sample(dir, "organizer", { service }, `export function activate(ctx) {
    const old = ctx.deps.bookmarks.has;
    let available;
    const stop = ctx.services.watch("bookmarks", () => { available = !!ctx.deps.bookmarks; });
    ctx.onDispose(() => { stop(); stop(); });
    ctx.provide("organizer", { has({ message }) {
      if (message === "available") return available;
      return (message === "old" ? old : ctx.deps.bookmarks.has)({ message: "ref-1" });
    } });
  }`);
  create([await read(root), await read(await sample(dir, "bookmarks")), await read(await sample(dir, "storage"))]);
  kernel.grant(organizer, "bookmarks", bookmarks, "bookmarks");
  kernel.grant(bookmarks, "storage", storage, "storage");
  const has = query();
  expect(await has({ message: "old" })).toBe(true);
  await kernel.revoke(organizer, "bookmarks");
  expect(await has({ message: "available" })).toBe(false);
  kernel.grant(organizer, "bookmarks", bookmarks, "bookmarks");
  expect(await has({ message: "available" })).toBe(true);
  await expect(has({ message: "old" })).rejects.toMatchObject({ code: "forbidden" });
  expect(await has({ message: "fresh" })).toBe(true);
});

it("rolls back a dependency first used through an optional call during failed activation", async () => {
  const service = { entry: "./service.mjs", ...services.organizer, inject: { bookmarks: { ...dependency, optional: true } } };
  const root = await sample(dir, "organizer", { service }, `export async function activate(ctx) {
    await ctx.deps.bookmarks.has({ message: "ref-1" });
    throw new Error("failed");
  }`);
  create([await read(root), await read(await sample(dir, "bookmarks")), await read(await sample(dir, "storage"))]);
  kernel.grant(organizer, "bookmarks", bookmarks, "bookmarks");
  kernel.grant(bookmarks, "storage", storage, "storage");
  await expect(query()({ message: "ref-1" })).rejects.toMatchObject({ code: "unavailable" });
  expect(kernel.stats().services).toBe(0);
});

it("joins explicit stop to an activation rollback already awaiting cleanup", async () => {
  let entered!: () => void, finish!: () => void;
  const disposing = new Promise<void>(resolve => { entered = resolve; });
  const blocked = new Promise<void>(resolve => { finish = resolve; });
  let releases = 0;
  const file = join(dir, "released");
  await setup({
    launch(info, bridge) {
      const runtime = localRuntime(info, bridge);
      if (info.plugin.id !== organizer) return runtime;
      return { ...runtime, async dispose() {
        releases++;
        entered();
        await blocked;
        return runtime.dispose();
      } };
    },
  }, { organizer: `import {appendFile} from "node:fs/promises";
    export function activate(ctx) {
      ctx.onDispose(() => appendFile(${JSON.stringify(file)}, "done"));
      throw new Error("activation failed");
    }` });
  const pending = query()({ message: "ref-1" }).catch(error => error.code);
  await disposing;
  const stopping = kernel.stop(organizer);
  finish();
  await stopping;
  expect(await pending).toBe("unavailable");
  expect(await readFile(file, "utf8")).toBe("done");
  expect(releases).toBe(1);
  expect(kernel.stats()).toMatchObject({ services: 0, requests: 0, subscriptions: 0 });
});

it("drains accepted reads before ordered disposal, allowing only original ready dependencies", async () => {
  const out = join(dir, "shutdown");
  const header = `import { appendFileSync } from "node:fs";
    const log = value => appendFileSync(${JSON.stringify(out)}, value);`;
  await setup({}, {
    organizer: header + `
      export function activate(ctx) {
        ctx.provide("organizer", { async has({message}) {
          log("A"); await new Promise(resolve => setTimeout(resolve, 120));
          return ctx.deps.bookmarks.has({ message });
        } });
        ctx.onDispose(async () => {
          if (ctx.signal.aborted && await ctx.deps.bookmarks.has({ message: "ref-1" })) log("B");
        });
      }`,
    bookmarks: header + `
      export function activate(ctx) {
        ctx.provide("bookmarks", { has: ({message}) => ctx.deps.storage.has({key:message}) });
        ctx.onDispose(async () => {
          if (ctx.signal.aborted && await ctx.deps.storage.has({ key:"resource-1" })) log("C");
        });
      }`,
  });
  const has = query();
  const result = has({ message: "ref-1" });
  await expect.poll(() => readFile(out, "utf8"), { timeout: 5000 }).toBe("A");
  const stopped = kernel.drain();
  await expect(has({ message: "ref-1" })).rejects.toThrow();
  await expect(result).resolves.toBe(true);
  await stopped;
  expect(await readFile(out, "utf8")).toBe("ABC");
  expect(kernel.stats().services).toBe(0);
});

it("does not wake an unused optional dependency to clean up or let hung requests block shutdown", async () => {
  const starts: string[] = [];
  const root = await sample(dir, "organizer", {
    service: { entry: "./service.mjs", ...services.organizer, inject: { bookmarks: { ...dependency, optional: true } } },
  }, `
    export function activate(ctx) {
      ctx.provide("organizer", { has() { return new Promise(() => {}) } });
      ctx.onDispose(() => ctx.deps.bookmarks.has({ message:"ref-1" }));
    }`);
  create([await read(root), await read(await sample(dir, "bookmarks")), await read(await sample(dir, "storage"))],
    { onStart: id => starts.push(id) });
  kernel.grant(organizer, "bookmarks", bookmarks, "bookmarks");
  kernel.grant(bookmarks, "storage", storage, "storage");
  const request = expect(query()({ message: "ref-1" })).rejects.toMatchObject({ code: "unavailable" });
  await expect.poll(() => kernel.status(organizer)?.ready, { timeout: 5000 }).toBe(true);
  await kernel.drain(undefined, 30);
  await request;
  expect(starts).toEqual([organizer]);
  expect(kernel.stats().cleanupErrors).toBe(1);
});

it("keeps admission closed between worker exit and publication of its replacement", async () => {
  await setup();
  const has = query();
  await expect(has({ message: "ref-1" })).resolves.toBe(true);
  let checked = false;
  await kernel.drain(bookmarks, 2000, async () => {
    checked = true;
    await expect(query("late")({ message: "ref-1" })).rejects.toMatchObject({ code: "unavailable" });
    expect(kernel.status(bookmarks)).toBeUndefined();
  });
  expect(checked).toBe(true);
});
