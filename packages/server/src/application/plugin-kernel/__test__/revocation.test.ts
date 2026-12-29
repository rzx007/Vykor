import { expect, it } from "vitest";
import { join } from "node:path";
import { readFile, writeFile } from "node:fs/promises";
import { useDaemon, app, binding, books, boot, crane, dir, host, install, open, provider, sample, setup, trail } from "./helpers.js";

useDaemon();

it("revokes just one consumer while both watch and query the same process", async () => {
  const { saved } = await setup();
  const path = JSON.stringify(join(dir, "release"));
  await install(await sample(books, provider, `
    import { existsSync, appendFileSync } from "node:fs";
    export function activate(ctx) {
      let calls = 0;
      ctx.provide("bookmarks", {
        async has({ message }, { signal }) {
          if (++calls === 2) {
            appendFileSync(${path} + ".started", "1");
            signal.addEventListener("abort", () => appendFileSync(${path} + ".abort", "1"));
            while (!existsSync(${path})) await new Promise(r => setTimeout(r, 15));
          }
          return ctx.deps.storage.has({ key: message });
        }
      });
      ctx.state.provide("bookmarks", "has", (_, { signal, update }) => {
        const timer = setInterval(() => {
          if (existsSync(${path})) { clearInterval(timer); update(13, false); }
        }, 20);
        signal.addEventListener("abort", () => clearInterval(timer));
        return { revision: 12, value: true };
      });
    }`, "1.0.1"));
  const a = open(), b = open(crane);
  const input = { message: a.message(saved) }, other = { message: b.message(saved) };
  const left: number[] = [], right: number[] = [];
  const cancel = a.subscribe("has", input, frame => left.push(frame.revision));
  b.subscribe("has", other, frame => right.push(frame.revision));
  await expect.poll(() => [left, right], { timeout: 30000 }).toEqual([[12], [12]]);
  const pid = host.status(books)?.pid;
  expect(pid).toBeTruthy();
  await expect(a.methods.has!(input)).resolves.toBe(true);
  const denied = expect(b.methods.has!(other)).rejects.toMatchObject({ code: "forbidden" });
  await expect.poll(() => readFile(join(dir, "release.started"), "utf8"), { timeout: 15000 }).toBe("1");
  await host.revoke(crane, "bookmarks");
  await denied;
  await expect.poll(() => readFile(join(dir, "release.abort"), "utf8"), { timeout: 15000 }).toBe("1");
  await writeFile(join(dir, "release"), "");
  await expect.poll(() => left, { timeout: 10000 }).toEqual([12, 13]);
  expect(right).toEqual([12]);
  await expect(a.methods.has!(input)).resolves.toBe(true);
  expect(host.status(books)?.pid).toBe(pid);
  await host.approve(binding(crane));
  await expect(b.methods.has!(other)).rejects.toThrow();
  const renewed = open(crane);
  await expect(renewed.methods.has!(other)).rejects.toThrow();
  await expect(renewed.methods.has!({ message: renewed.message(saved) })).resolves.toBe(true);
  cancel();
  cancel();
  await host.revoke(crane, "bookmarks");
  await app.close();
  await boot();
  expect(() => open(crane)).toThrow();
  expect(host.stats().subscriptions).toBe(0);
});

it("binds resources to the actual caller, entry, method and approved session", async () => {
  const { saved } = await setup();
  const a = open(), b = open(crane);
  expect(() => host.open(trail, "bookmarks", "forged")).toThrow();
  expect(() => a.message({ ...saved, sessionId: "foreign" })).toThrow();
  await expect(host.approve({ ...binding(), methods: ["write"] })).rejects.toThrow();
  await expect(host.approve({ ...binding(), resource: "data" })).rejects.toThrow();
  await expect(b.methods.has!({ message: a.message(saved) })).rejects.toMatchObject({ code: "forbidden" });
  await expect(a.methods.has!({ message: saved.messageId })).rejects.toMatchObject({ code: "forbidden" });
  await expect(a.methods.has!({ message: a.message(saved), from: crane })).rejects.toMatchObject({ code: "invalid" });
  await app.close();
  await boot({ ownsSession: () => false });
  expect(() => open().message(saved)).toThrow();
});
