import { writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { it, expect } from "vitest";
import { useDaemon, app, boot, host, dir, setup, sample, books, install, provider, open, storage, trail, consumer } from "./helpers.js";

useDaemon();

const requested = { ...provider, activation: "startup", keepAlive: true };
it.each([[false,false],[false,true],[true,false],[true,true]])("separates startup %s and keepAlive %s", async (startup, keepAlive) => {
  const { saved } = await setup();
  await install(await sample(books, requested, `
    export function activate(ctx) {
      setInterval(() => {}, 50);
      ctx.provide("bookmarks", { has: ({ message }) => ctx.deps.storage.has({ key: message }) });
    }`, "1.0.2"));
  await host.setMode(books, { startup, keepAlive });
  await app.close();
  await boot({ idleMs: 750 });
  expect(host.status(books)?.ready ?? false).toBe(startup);
  const client = open();
  await expect(client.methods.has!({ message: client.message(saved) })).resolves.toBe(true);
  client.close();
  await expect.poll(() => host.status(trail), { timeout: 20000 }).toBeUndefined();
  if (keepAlive) expect(host.status(books)?.ready).toBe(true);
  else await expect.poll(() => host.status(books), { timeout: 20000 }).toBeUndefined();
  await app.close();
  expect(host.stats().processes).toHaveLength(0);
  await boot();
  expect(host.status(books)?.ready ?? false).toBe(startup);
  await host.setEnabled(false);
  expect(host.stats().processes).toHaveLength(0);
  expect(() => open()).toThrow();
  await host.setEnabled(true);
  const again = open();
  await expect(again.methods.has!({ message: again.message(saved) })).resolves.toBe(true);
});

it("checks update compatibility, recovers a known-good version and redacts diagnostics", async () => {
  const { saved } = await setup();
  const old = open();
  const message = old.message(saved);
  await expect(old.methods.has!({ message })).resolves.toBe(true);
  const pid = host.status(books)?.pid;
  const broken = "throw Error('secret-token message-body ' + import.meta.url)";
  await expect(install(await sample(books, provider, broken, "1.0.1"))).rejects.toThrow();
  expect(host.status(books)?.ready).toBe(true);
  expect(host.status(books)?.pid).not.toBe(pid);
  await expect(old.methods.has!({ message })).rejects.toThrow();
  const client = open();
  await expect(client.methods.has!({ message: client.message(saved) })).resolves.toBe(true);
  const logs = host.diagnostics();
  expect(logs.some(item => item.requestId && item.instance && item.contract && item.durationMs !== undefined)).toBe(true);
  expect(logs.some(item => item.plugin === books && item.phase === "activate" && item.error)).toBe(true);
  for (const sensitive of ["secret-token", "message-body", "file://", dir, saved.messageId, message]) {
    expect(JSON.stringify(logs)).not.toContain(sensitive);
  }
  await expect(install(await sample(books, { ...provider, dataVersion: 2 }, broken, "2.0.0"))).rejects.toThrow();
  expect(host.status(books)?.ready).toBeFalsy();
  await app.close();
  await boot();
  expect(() => open()).toThrow();
});

it("limits consecutive activation failures and permits an explicit retry", async () => {
  const path = join(dir, "fixed");
  await install(await sample(books, requested, `
    import { existsSync } from "node:fs";
    export function activate(ctx) {
      if (!existsSync(${JSON.stringify(path)})) throw Error("offline");
      ctx.provide("bookmarks", { has: () => false });
    }`));
  await host.approve(storage());
  await host.setMode(books, { startup: true, keepAlive: true });
  await app.close();
  await boot({ retryMs: 20 });
  await expect.poll(() => host.diagnostics().filter(item => item.phase === "activate" && item.plugin === books && item.error).length,
    { timeout: 60000 }).toBe(3);
  await writeFile(path, "");
  await host.retry(books);
  expect(host.status(books)?.ready).toBe(true);
});

it("holds a real subscription through idle, then cleans up through authorized dependencies on service shutdown", async () => {
  const { saved } = await setup();
  const out = join(dir, "order");
  const header = `import { appendFileSync } from "node:fs";
    const record = v => appendFileSync(${JSON.stringify(out)}, v);`;
  await install(await sample(trail, consumer, header + `
    export function activate(ctx) {
      let last;
      ctx.provide("organizer", { has: input => { last = input; return ctx.deps.bookmarks.has(input); } });
      ctx.onDispose(async () => {
        if (ctx.signal.aborted && await ctx.deps.bookmarks.has(last)) record("A");
      });
    }`, "1.0.1"));
  await install(await sample(books, provider, header + `
    export function activate(ctx) {
      let key;
      ctx.provide("bookmarks", { has: ({ message }) => { key = message; return ctx.deps.storage.has({key}); } });
      ctx.state.provide("bookmarks", "has", () => ({ revision: 1, value: true }));
      ctx.onDispose(async () => {
        if (ctx.signal.aborted && await ctx.deps.storage.has({key})) record("B");
      });
    }`, "1.0.1"));
  await app.close();
  await boot({ idleMs: 900 });
  const client = open();
  const input = { message: client.message(saved) };
  const seen: number[] = [];
  client.subscribe("has", input, s => seen.push(s.revision));
  await expect.poll(() => seen, { timeout: 20000 }).toEqual([1]);
  const pid = host.status(books)!.pid;
  await new Promise(resolve => setTimeout(resolve, 1500));
  expect(host.status(books)?.pid).toBe(pid);
  await expect(client.methods.has!(input)).resolves.toBe(true);
  await host.setEnabled(false);
  expect(await readFile(out, "utf8")).toBe("AB");
  expect(host.stats()).toMatchObject({ requests: 0, subscriptions: 0, processes: [] });
});

it("restores a resident consumer after its lazy required provider crashes, without retrying the call", async () => {
  const { saved } = await setup();
  await install(await sample(trail, { ...consumer, keepAlive: true }, `
    export function activate(ctx) {
      ctx.provide("organizer", { has: input => ctx.deps.bookmarks.has(input) });
    }`, "1.0.1"));
  await host.setMode(trail, { startup: false, keepAlive: true });
  const client = open();
  const message = client.message(saved);
  await expect(client.methods.has!({ message })).resolves.toBe(true);
  const oldConsumer = host.status(trail)!.pid!;
  const oldProvider = host.status(books)!.pid!;
  process.kill(oldProvider, "SIGKILL");
  await expect.poll(() => {
    const live = host.status(trail);
    return live?.ready && live.pid !== oldConsumer;
  }, { timeout: 10000 }).toBe(true);
  expect(host.status(books)?.pid).not.toBe(oldProvider);
  await expect(client.methods.has!({ message })).rejects.toThrow();
  expect(host.diagnostics().filter(e => e.phase === "dispatch" && e.plugin === books)).toHaveLength(1);
});
