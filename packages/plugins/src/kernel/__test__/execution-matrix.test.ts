import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localRuntime, type Control } from "../context.js";
import { bookmarks, create, dir, kernel, organizer, query, read, setup, storage } from "./helpers.js";
import { query as dependency, sample, services } from "./fixtures/packages.js";
import { computePluginBehaviorDigest } from "../../installation/cache.js";

const root = fileURLToPath(new URL("../../../../../", import.meta.url));
const build = createRequire(join(root, "apps/desktop/package.json"))("esbuild").build;
const chordModules = process.env.VYKOR_CHORD_MODULES;
let bundle: string;
let launch: typeof import("../process.js").processRuntime;
let worker: string;
let digests: string[] | undefined;

beforeAll(async () => {
  bundle = await mkdtemp(join(tmpdir(), "vykor-bundle-"));
  const kernelDir = fileURLToPath(new URL("../", import.meta.url));
  worker = join(bundle, "worker-entry.mjs");
  await build({
    entryPoints: [join(kernelDir, "process.ts"), join(kernelDir, "worker-entry.mjs")],
    bundle: true, platform: "node", target: "node22", format: "esm", outdir: bundle,
    outExtension: { ".js": ".mjs" },
    ...(chordModules && {
      nodePaths: [chordModules],
      banner: { js: "import { createRequire as makeRequire } from 'node:module'; const require = makeRequire(import.meta.url);" },
      plugins: [{ name: "compare-chord", setup(builder: any) {
        builder.onResolve({ filter: /^\.\/channel\.js$/ }, ({ importer }: { importer: string }) =>
          [join(kernelDir, "process.ts"), join(kernelDir, "worker-entry.mjs")].includes(importer)
            ? { path: join(kernelDir, "__test__/comparison/chord.mjs") } : undefined);
      } }],
    }),
  });
  launch = (await import(/* @vite-ignore */ pathToFileURL(join(bundle, "process.mjs")).href)).processRuntime;
  console.log("bundled IPC", chordModules ? "Chord" : "Node", (await stat(worker)).size, "bytes");
});
afterAll(async () => { if (bundle) await rm(bundle, { recursive: true, force: true }); });

function barrier() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

const modes = [[false, false], [true, false], [false, true], [true, true]] as const;

it.each(modes)("runs identical modules (organizer process %s, bookmarks process %s)", async (a, b) => {
  const starts: string[] = [];
  const workers = new Set([...(a ? [organizer] : []), ...(b ? [bookmarks] : [])]);
  let gate: ReturnType<typeof barrier> | undefined;
  const pending: Control[] = [];
  const plugins = await setup({
    onStart: id => starts.push(id),
    launch(info, bridge) {
      if (workers.has(info.plugin.id)) return launch(info, bridge, { worker });
      const runtime = localRuntime(info, bridge);
      if (info.plugin.id !== storage) return runtime;
      return { ...runtime, async invoke(alias, method, input, control) {
        if (gate) {
          pending.push(control);
          await gate.wait; // Deliberately return a late result, even after cancellation.
        }
        return runtime.invoke(alias, method, input, control);
      } };
    },
  });
  digests ??= plugins.map(p => p.digest);
  expect(plugins.map(p => p.digest)).toEqual(digests);
  const left = query("left"), right = query("right");
  const hit = { message: "ref-1" }, miss = { message: "ref-2" };
  const first = new AbortController();
  const ten = Array.from({ length: 10 }, (_, i) => left(i % 2 ? hit : miss, { signal: i ? undefined : first.signal }));
  first.abort();
  await expect(ten.shift()).rejects.toMatchObject({ code: "cancelled" });
  expect(await Promise.all(ten)).toEqual([true, false, true, false, true, false, true, false, true]);
  expect(hit).toEqual({ message: "ref-1" });
  expect(starts).toEqual([storage, bookmarks, organizer]);
  const pids = kernel.stats().processes;
  expect(new Set(pids).size).toBe(workers.size);
  expect(pids).not.toContain(process.pid);
  expect(kernel.stats()).toMatchObject({ services: 3, subscriptions: 1, requests: 0 });
  await expect(left({ message: "unapproved" })).rejects.toMatchObject({ code: "forbidden" });

  async function hold(signal?: AbortSignal) {
    gate = barrier();
    pending.length = 0;
    const result = left(hit, { signal }).catch(err => err.code);
    await vi.waitFor(() => expect(pending).toHaveLength(1), { timeout: 5000 });
    return { result };
  }
  async function release() {
    await vi.waitFor(() => expect(pending[0]?.signal.aborted).toBe(true), { timeout: 5000 });
    gate!.release();
    gate = undefined;
    await vi.waitFor(() => expect(kernel.stats().requests).toBe(0), { timeout: 5000 });
  }
  const controller = new AbortController();
  const cancelled = await hold(controller.signal);
  controller.abort();
  expect(await cancelled.result).toBe("cancelled");
  await release();
  expect(await right(miss)).toBe(false);

  const revoked = await hold();
  kernel.disconnect("left");
  expect(await revoked.result).toBe("forbidden");
  await release();
  await expect(left(hit)).rejects.toMatchObject({ code: "forbidden" });
  expect(await right(hit)).toBe(true);
  expect(kernel.stats().processes).toEqual(pids);
  expect(await query("left")(miss)).toBe(false);
  await expect(left(hit)).rejects.toMatchObject({ code: "forbidden" });

  gate = barrier();
  pending.length = 0;
  const disconnected = right(hit).catch(err => err.code);
  await vi.waitFor(() => expect(pending).toHaveLength(1), { timeout: 5000 });
  if (pids.length) process.kill(pids.at(-1)!, "SIGKILL");
  else await kernel.stop(bookmarks);
  expect(await disconnected).toBe("unavailable");
  await release();
  await vi.waitFor(() => expect(kernel.stats()).toMatchObject({ subscriptions: 0, processes: [] }), { timeout: 5000 });
  await expect(right(hit)).rejects.toMatchObject({ code: "unavailable" });
  expect(await query("new")(hit)).toBe(true);
  expect(kernel.stats().subscriptions).toBe(1);
  expect(kernel.stats().processes).toHaveLength(workers.size);
  await kernel.close();
  expect(kernel.stats()).toMatchObject({ requests: 0, subscriptions: 0, services: 0, processes: [], cleanupErrors: 0 });
  expect(await Promise.all(plugins.map(p => computePluginBehaviorDigest(p.root)))).toEqual(digests);
});

it("rejects incompatible protocols before importing a worker module", async () => {
  const marker = join(dir, "imported");
  await setup({ launch: (info, bridge) => info.plugin.id === organizer
    ? launch(info, bridge, { worker, versions: [999] }) : localRuntime(info, bridge) },
    { organizer: `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'oops')` });
  await expect(query()({ message: "ref-1" })).rejects.toMatchObject({ code: "incompatible" });
  await expect(stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
  expect(kernel.stats()).toMatchObject({ services: 0, processes: [], subscriptions: 0 });
});

it("revokes one subscription and nested call, keeping the shared worker alive for its peer", async () => {
  const service = { entry: "./service.mjs", ...services.organizer, inject: { bookmarks: { ...dependency, optional: true } } };
  const source = `export function activate(ctx) {
    let available, stop;
    const original = ctx.deps.bookmarks.has;
    function subscribe() {
      stop = ctx.services.watch("bookmarks", live => {
        available = live && !!ctx.deps.bookmarks;
        if (!available) stop?.();
      });
    }
    subscribe();
    ctx.provide("organizer", { has({ message }) {
      if (message === "watch") return available;
      if (message === "subscribe") { subscribe(); return available; }
      if (message === "old") return original({ message: "ref-1" });
      return ctx.deps.bookmarks.has({ message });
    } });
  }`;
  const second = "example.second";
  const packages = await Promise.all([
    sample(dir, "storage"), sample(dir, "bookmarks"),
    sample(dir, "organizer", { service }, source),
    sample(join(dir, "other"), "organizer", { service, id: second }, source),
  ]);
  let gate: ReturnType<typeof barrier> | undefined;
  const waiting = barrier();
  const pids = new Map<string, number>();
  create(await Promise.all(packages.map(read)), {
    resolveMessage: (ref, binding) => ref === "ref-1" && binding.to === bookmarks ? "resource-1" : undefined,
    launch(info, bridge) {
      if (info.plugin.id !== storage) {
        const runtime = launch(info, bridge, { worker });
        pids.set(info.plugin.id, runtime.pid!);
        return runtime;
      }
      const runtime = localRuntime(info, bridge);
      return { ...runtime, async invoke(alias, method, input, control) {
        if (gate) { waiting.release(); await gate.wait; }
        return runtime.invoke(alias, method, input, control);
      } };
    },
  });
  kernel.grant(bookmarks, "storage", storage, "storage");
  for (const from of [organizer, second]) kernel.grant(from, "bookmarks", bookmarks, "bookmarks");
  const left = query(), right = kernel.connect("b", second, "organizer", ["has"]).has!;
  const hit = { message: "ref-1" };
  expect(await Promise.all([left(hit), right(hit)])).toEqual([true, true]);
  expect(kernel.stats().subscriptions).toBe(2);
  const provider = pids.get(bookmarks);
  gate = barrier();
  const blocked = left(hit).catch(e => e.code);
  await waiting.wait;
  await kernel.revoke(organizer, "bookmarks");
  expect(await blocked).toBe("forbidden");
  gate.release();
  gate = undefined;
  await vi.waitFor(() => expect(kernel.stats().subscriptions).toBe(1), { timeout: 5000 });
  expect(await left({ message: "watch" })).toBe(false);
  expect(await right(hit)).toBe(true);
  expect(await right({ message: "watch" })).toBe(true);
  kernel.grant(organizer, "bookmarks", bookmarks, "bookmarks");
  expect(await left({ message: "subscribe" })).toBe(true);
  await expect(left({ message: "old" })).rejects.toMatchObject({ code: "forbidden" });
  expect(await left(hit)).toBe(true);
  expect(kernel.stats().subscriptions).toBe(2);
  expect(pids.get(bookmarks)).toBe(provider);
  await kernel.close();
  expect(kernel.stats()).toMatchObject({ requests: 0, subscriptions: 0, services: 0, processes: [] });
});

it("rejects a forged binding and a foreign method before the storage call", async () => {
  await setup({
    launch(info, bridge) {
      if (info.plugin.id !== organizer) return localRuntime(info, bridge);
      const runtime = localRuntime(info, bridge);
      return { ...runtime, async invoke(_alias, _method, _input, control) {
        await expect(bridge.call("foreign", "has", { message: "ref-1" }, control)).rejects.toMatchObject({ code: "forbidden" });
        await expect(bridge.call(info.refs.bookmarks!.token, "write", {}, control)).rejects.toMatchObject({ code: "forbidden" });
        return true;
      } };
    },
  });
  expect(await query()({ message: "ref-1" })).toBe(true);
});

it("passes the target's deadline to standalone background dependency calls", async () => {
  let read: (() => Promise<unknown>) | undefined;
  let remaining = 0;
  await setup({
    timeoutMs: target => target === bookmarks ? 90_000 : undefined,
    launch(info, bridge) {
      if (info.plugin.id !== organizer) return localRuntime(info, bridge);
      return localRuntime(info, { ...bridge, async call(_token, _method, _input, options) {
        remaining = (options.deadline ?? 0) - Date.now();
        return true;
      } }, ctx => {
        read = () => ctx.deps.bookmarks!.has!({ message: "ref" });
        ctx.provide("organizer", { has: () => true });
      });
    },
  });
  await kernel.start(organizer);
  await read!();
  expect(remaining).toBeGreaterThan(80_000);
});

it("enforces the remaining deadline on nested requests", async () => {
  const controls: Control[] = [];
  await setup({
    timeoutMs: 12000,
    launch(info, bridge) {
      const runtime = info.plugin.id === storage ? localRuntime(info, bridge) : launch(info, bridge, { worker });
      return { ...runtime, async invoke(alias, method, input, control) {
        controls.push(control);
        if (info.plugin.id === storage) {
          await new Promise(resolve => control.signal.addEventListener("abort", resolve, { once: true }));
        }
        return runtime.invoke(alias, method, input, control);
      } };
    },
  });
  await expect(query()({ message: "ref-1" })).rejects.toMatchObject({ code: "timeout" });
  expect(controls).toHaveLength(3);
  expect(new Set(controls.map(c => c.deadline)).size).toBe(1);
  await vi.waitFor(() => expect(controls.every(c => c.signal.aborted)).toBe(true), { timeout: 5000 });
  await vi.waitFor(() => expect(kernel.stats().requests).toBe(0), { timeout: 5000 });
});

it("keeps the instance reserved until the original worker confirms exit", async () => {
  const hold = barrier(), entered = barrier();
  let launches = 0;
  await setup({
    launch(info, bridge) {
      if (info.plugin.id !== bookmarks) return localRuntime(info, bridge);
      launches++;
      const runtime = launch(info, bridge, { worker });
      return { ...runtime, async dispose(graceful) {
        entered.release();
        await hold.wait;
        return runtime.dispose(graceful);
      } };
    },
  });
  await expect(query()({ message: "ref-1" })).resolves.toBe(true);
  const pid = kernel.status(bookmarks)!.pid!;
  const stopping = kernel.stop(bookmarks);
  try {
    await entered.wait;
    expect(kernel.status(bookmarks)!.pid).toBe(pid);
    await expect(kernel.start(bookmarks)).rejects.toMatchObject({ code: "unavailable" });
    expect(launches).toBe(1);
  } finally {
    hold.release();
    await stopping;
  }
  await kernel.start(bookmarks);
  expect(launches).toBe(2);
  expect(kernel.status(bookmarks)!.pid).not.toBe(pid);
});
