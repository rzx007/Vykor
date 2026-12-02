import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { CURRENT_PROTOCOL_VERSION, PROTOCOL_VERSION_HEADER } from "@vykor/protocol";
import { SessionStore } from "@vykor/services";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readDaemonRegistry } from "../../daemon/paths.js";
import {
  runRegisteredDaemon,
  type RegisteredDaemonOptions,
} from "../../daemon-host/registered-daemon.js";

let root: string;
let base: string;
let target: string;
let targetStore: string;
let registry: string;
let state: string;
let stop: AbortController;
let run: Promise<void> | undefined;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "vk-registered-"));
  base = join(root, "data");
  target = join(root, "restored");
  targetStore = join(target, "sessions.db");
  registry = join(base, "daemon", "registry.json");
  state = join(base, "daemon", "data-location.json");
  await mkdir(target);
  await writeFile(targetStore, "SQLite format 3\0");
  stop = new AbortController();
  run = undefined;
});

afterEach(async () => {
  stop.abort();
  await run;
  await rm(root, { recursive: true, force: true });
});

function launch(overrides: Partial<RegisteredDaemonOptions> = {}) {
  const opened: string[] = [];
  const closed: string[] = [];
  const activated: string[] = [];
  const runtimeOptions: Parameters<NonNullable<RegisteredDaemonOptions["start"]>>[0][] = [];
  const start: NonNullable<RegisteredDaemonOptions["start"]> = async (options) => {
    runtimeOptions.push(options);
    const path = options.storePath!;
    opened.push(path);
    return {
      listen: { url: `http://127.0.0.1:${9000 + opened.length}` },
      server: {
        store: { path },
        close: async () => { closed.push(path); },
        application: { activateBackgroundWork: () => { activated.push(path); } },
      },
    };
  };
  run = runRegisteredDaemon({
    launcher: "cli",
    version: "0.1.0",
    baseDataDirectory: base,
    signal: stop.signal,
    start,
    ...overrides,
  });
  void run.catch(() => {});
  return { opened, closed, activated, start, runtimeOptions };
}

function launchFixture(launcher: "desktop" | "cli") {
  const require = createRequire(import.meta.url);
  const requireFromVitest = createRequire(require.resolve("vitest/package.json"));
  const viteNode = requireFromVitest.resolve("vite-node/vite-node.mjs");
  const config = fileURLToPath(new URL("../../../../../vitest.config.ts", import.meta.url));
  const fixture = fileURLToPath(new URL("./registered-daemon-fixture.ts", import.meta.url));
  const child = spawn(process.execPath, [viteNode, "--config", config, fixture], {
    env: { ...process.env, VYKOR_TEST_LAUNCHER: launcher, VYKOR_TEST_BASE_DATA: base },
    stdio: ["ignore", "ignore", "pipe", "ipc"],
    windowsHide: true,
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  const reported = new Promise<{
    launcher: "desktop" | "cli"; pid: number; ownerPid: number; sessionIds: string[]; eventSeq: number;
  }>((resolve, reject) => {
    child.once("message", (message) => resolve(message as Parameters<typeof resolve>[0]));
    child.once("error", reject);
    void exited.then(({ code, signal }) => reject(new Error(`${launcher} fixture exited (code=${code}, signal=${signal}): ${stderr}`)));
  });
  return {
    reported,
    async stop() {
      if (child.connected) child.send("stop", () => {});
      const exitedPromptly = await Promise.race([
        exited.then(() => true),
        sleep(10_000, false, { ref: false }),
      ]);
      if (!exitedPromptly) child.kill();
      const result = await exited;
      return { launcher, ...result, timedOut: !exitedPromptly, stderr };
    },
  };
}

describe("registered daemon", () => {
  it.each([
    { launcher: "cli", browser: false, developer: false },
    { launcher: "desktop", browser: false, developer: false },
    { launcher: "desktop", enableDesktopBrowser: true, browser: true, developer: false },
    { launcher: "desktop", enableDesktopBrowser: true, enableBrowserDeveloper: true, browser: true, developer: true },
  ] as const)("passes explicit browser options independently of the $launcher execution policy ($browser/$developer)", async ({ browser, developer, ...options }) => {
    const { runtimeOptions } = launch(options);
    await vi.waitFor(() => expect(readDaemonRegistry(registry)?.pid).toBe(process.pid));
    expect(Boolean(runtimeOptions[0]?.enableDesktopBrowser)).toBe(browser);
    expect(Boolean(runtimeOptions[0]?.enableBrowserDeveloper)).toBe(developer);
    expect(runtimeOptions[0]?.executionSurface).toBe("desktop_managed");
  });

  it("opens the registered database and keeps the registry in the base directory", async () => {
    await mkdir(join(base, "daemon"), { recursive: true });
    await writeFile(state, JSON.stringify({
      version: 1, location: { directory: target, storePath: targetStore },
    }));
    const { opened } = launch();
    await vi.waitFor(() => expect(readDaemonRegistry(registry)?.storePath).toBe(targetStore));
    expect(opened).toEqual([targetStore]);
    expect(JSON.parse(await readFile(state, "utf8")).location).toEqual({
      directory: target, storePath: targetStore,
    });
    expect(readDaemonRegistry(join(target, "daemon", "registry.json"))).toBeUndefined();
  });

  it("holds the fixed registry exclusively before opening a database", async () => {
    const { opened, start } = launch();
    await vi.waitFor(() => expect(readDaemonRegistry(registry)?.pid).toBe(process.pid));
    await expect(runRegisteredDaemon({
      launcher: "desktop", version: "0.1.0", baseDataDirectory: base, start,
    })).rejects.toThrow();
    expect(opened).toHaveLength(1);
  });

  it("shares one registered owner, session and event stream between desktop and CLI processes", async () => {
    const storePath = join(base, "session-runtime", "sessions.db");
    await mkdir(join(base, "session-runtime"), { recursive: true });
    const store = new SessionStore({ path: storePath });
    let eventSeq: number;
    try {
      const session = store.sessions.create({ id: "shared-session", cwd: root, model: "test" });
      const created = store.conversations.listEvents({ sessionId: session.id })
        .find(event => event.type === "session.created");
      if (!created) throw new Error("The seeded session did not produce a creation event.");
      eventSeq = created.seq;
    } finally {
      store.close();
    }

    const desktop = launchFixture("desktop");
    const cli = launchFixture("cli");
    let exits: Awaited<ReturnType<typeof desktop.stop>>[];
    try {
      const [desktopResult, cliResult] = await Promise.race([
        Promise.all([desktop.reported, cli.reported]),
        sleep(45_000, undefined, { ref: false }).then(() => { throw new Error("Daemon fixtures timed out."); }),
      ]);
      const owner = readDaemonRegistry(registry)!;
      expect(desktopResult.pid).not.toBe(cliResult.pid);
      expect(desktopResult.ownerPid).toBe(cliResult.ownerPid);
      expect([desktopResult.pid, cliResult.pid]).toContain(owner.pid);
      expect(owner.pid).toBe(desktopResult.ownerPid);
      expect(owner.launcher).toBe(owner.pid === desktopResult.pid ? "desktop" : "cli");
      expect(owner.storePath).toBe(storePath);
      expect(desktopResult.sessionIds).toEqual(["shared-session"]);
      expect(cliResult.sessionIds).toEqual(["shared-session"]);
      expect([desktopResult.eventSeq, cliResult.eventSeq]).toEqual([eventSeq, eventSeq]);
    } finally {
      exits = await Promise.all([desktop.stop(), cli.stop()]);
    }
    for (const exit of exits) {
      expect(exit, `${exit.launcher} fixture failed to exit cleanly: ${JSON.stringify(exit)}`).toMatchObject({
        code: 0, signal: null, timedOut: false,
      });
    }
    expect(readDaemonRegistry(registry)).toBeUndefined();
  }, 65_000);

  it("lets a system service wait for an already running on-demand daemon", async () => {
    const { opened, start } = launch();
    await vi.waitFor(() => expect(readDaemonRegistry(registry)?.supervised).toBe(false));
    const first = readDaemonRegistry(registry)!;
    const stopService = new AbortController();
    const service = runRegisteredDaemon({
      launcher: "desktop", supervised: true, version: "0.1.0", baseDataDirectory: base,
      signal: stopService.signal, start,
    });
    void service.catch(() => {});
    try {
      const stateBeforeRelease = await Promise.race([
        service.then(() => "exited", () => "failed"),
        sleep(100, "waiting"),
      ]);
      expect(stateBeforeRelease).toBe("waiting");
      expect(opened).toHaveLength(1);
      expect(readDaemonRegistry(registry)).toEqual(first);
      stop.abort();
      await run;
      await vi.waitFor(() => expect(readDaemonRegistry(registry)?.supervised).toBe(true), { timeout: 3_000 });
      expect(opened).toHaveLength(2);
    } finally {
      stopService.abort();
      await service;
    }
  });

  it("closes an opening runtime without publishing it when shutdown arrives", async () => {
    let allowOpen!: () => void;
    const waitToOpen = new Promise<void>((resolve) => { allowOpen = resolve; });
    let markOpening!: () => void;
    const opening = new Promise<void>((resolve) => { markOpening = resolve; });
    const entry = launch({
      async start(options) {
        markOpening();
        await waitToOpen;
        return entry.start(options);
      },
    });
    await opening;
    stop.abort();
    allowOpen();
    await run;
    expect(readDaemonRegistry(registry)).toBeUndefined();
    expect(entry.closed).toEqual(entry.opened);
    expect(entry.activated).toEqual([]);
  });

  it("skips startup when the watchdog worker no longer has permission to open", async () => {
    const entry = launch({
      shouldStart: async () => false,
      async start(options) {
        stop.abort();
        return await entry.start(options);
      },
    });
    await run;
    expect(entry.opened).toEqual([]);
    expect(readDaemonRegistry(registry)).toBeUndefined();
  });

  it("closes the opened runtime if the watchdog is disabled before registration", async () => {
    let enabled = true;
    const entry = launch({
      shouldStart: async () => enabled,
      async start(options) {
        const runtime = await entry.start(options);
        enabled = false;
        return runtime;
      },
    });
    const timeout = setTimeout(() => stop.abort(), 1_000);
    try {
      await run;
    } finally {
      clearTimeout(timeout);
    }
    expect(entry.opened).toHaveLength(1);
    expect(entry.closed).toEqual(entry.opened);
    expect(entry.activated).toEqual([]);
    expect(readDaemonRegistry(registry)).toBeUndefined();
  });

  it("keeps its registered database when the retired HTTP switch path is called", async () => {
    run = runRegisteredDaemon({
      launcher: "cli",
      version: "0.1.0",
      baseDataDirectory: base,
      signal: stop.signal,
    });
    void run.catch(() => {});
    await vi.waitFor(() => expect(readDaemonRegistry(registry)).toBeDefined(), { timeout: 10_000 });
    const active = readDaemonRegistry(registry)!;
    const headers = {
      authorization: `Bearer ${active.token}`,
      "content-type": "application/json",
      [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION),
    };
    const post = await fetch(`${active.url}/maintenance/data-switch`, {
      method: "POST",
      headers,
      body: JSON.stringify({ id: "obsolete", directory: target, storePath: targetStore }),
      signal: AbortSignal.timeout(5_000),
    });
    const get = await fetch(`${active.url}/maintenance/data-switch/obsolete`, {
      headers,
      signal: AbortSignal.timeout(5_000),
    });
    expect([post.status, get.status]).toEqual([404, 404]);
    await Promise.all([post.body?.cancel(), get.body?.cancel()]);
    expect(readDaemonRegistry(registry)).toEqual(active);
  }, 20_000);

  it("refuses to create an empty database at a missing registered location", async () => {
    await rm(targetStore);
    await mkdir(join(base, "daemon"), { recursive: true });
    await writeFile(state, JSON.stringify({
      version: 1,
      location: { directory: target, storePath: targetStore },
    }));
    const attempt = runRegisteredDaemon({
      launcher: "desktop",
      version: "0.1.0",
      baseDataDirectory: base,
      signal: stop.signal,
    });
    const completed = attempt.then(() => undefined, (error: unknown) => error);
    try {
      const error = await Promise.race([
        completed,
        vi.waitFor(() => expect(readDaemonRegistry(registry)).toBeDefined()).then(() => undefined),
      ]);
      expect(error).toBeInstanceOf(Error);
      expect(readDaemonRegistry(registry)).toBeUndefined();
      await expect(stat(targetStore)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      stop.abort();
      await completed;
    }
  });
});
