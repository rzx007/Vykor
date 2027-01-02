import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { GrantStore } from "../grants.js";
import { useDaemon, books, dir, host, install, open, provider, sample, setup } from "./helpers.js";

useDaemon();

it("does not write during inspection but persists the first resource and data directory across restarts", () => {
  for (const method of ["resource", "location"] as const) {
    const root = join(dir, method);
    const openStore = () => new GrantStore(root, "primary");
    const first = openStore();
    expect(first.approvals).toEqual([]);
    expect(existsSync(root)).toBe(false);
    const read = (store: GrantStore) => method === "resource"
      ? store.resource(books, { sessionId: "s", messageId: "m" })
      : store.location(books, "data");
    const original = read(first);
    expect(read(openStore())).toBe(original);
  }
});

it("recovers only snapshots across missing revisions and a real process death", async () => {
  const { saved } = await setup();
  const path = join(dir, "counts");
  await install(await sample(books, provider, `
    import { appendFileSync, existsSync } from "node:fs";
    export function activate(ctx) {
      const path = ${JSON.stringify(path)};
      ctx.provide("bookmarks", {
        async has() {
          appendFileSync(path, "W");
          await new Promise(() => {});
        }
      });
      ctx.state.provide("bookmarks", "has", (_, { update }) => {
        const first = !existsSync(path);
        appendFileSync(path, "S");
        if (first) {
          update(13, false); update(14, true); update(14, false); update(16, false);
          return { revision: 12, value: true };
        }
        return { revision: 16, value: false };
      });
    }`, "1.0.1"));
  const client = open();
  const input = { message: client.message(saved) };
  const frames: unknown[] = [];
  const stop = client.subscribe("has", input, frame => frames.push([frame.revision, frame.value]));
  await expect.poll(() => frames, { timeout: 30000 }).toEqual([[12,true],[13,false],[14,true],[16,false]]);
  expect(await readFile(path, "utf8")).toBe("SS");
  const pid = host.status(books)!.pid!;
  const failed = expect(client.methods.has!(input)).rejects.toMatchObject({ code: "unavailable" });
  await expect.poll(() => readFile(path, "utf8"), { timeout: 15000 }).toBe("SSW");
  process.kill(pid, "SIGKILL");
  await failed;
  await expect.poll(() => frames.length, { timeout: 30000 }).toBe(5);
  expect(host.status(books)?.pid).not.toBe(pid);
  expect(await readFile(path, "utf8")).toBe("SSWS");
  await expect(client.methods.has!(input)).rejects.toThrow();
  stop();
  stop();
});
