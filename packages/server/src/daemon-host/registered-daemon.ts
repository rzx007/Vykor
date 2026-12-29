import { mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { getChannelsDir, getDataDir } from "@vykor/host-config";
import { acquireDataRootWriter, dataRootHome, getDataRoot, getInitializedDataRootInputs } from "@vykor/host-config/paths";
import { startVykorDaemon, type VykorDaemonOptions } from "../daemon/default-daemon.js";
import {
  clearMatchingDaemonRegistry,
  createBearerToken,
  createDaemonRegistryEntry,
  readDaemonRegistry,
  writeDaemonRegistry,
  type DaemonRegistry,
} from "../daemon/paths.js";
import { shouldStartManagedDaemon } from "./auto-start-controller.js";
import {
  dataLocationFile,
  defaultDataLocation,
  readDataLocationState,
  type RegisteredDataLocation,
} from "./data-location.js";
import { daemonPidAlive } from "./lifecycle.js";
import { acquireRegistryLease } from "./registry-lease.js";
import { DaemonSystemService } from "./system-service.js";

type RegisteredRuntime = {
  listen: { url: string };
  server: {
    store: { path: string };
    close(): Promise<void>;
    application: { activateBackgroundWork?(): void | Promise<void> };
  };
};

type OpenedRuntime = RegisteredRuntime & { token: string; hostToken: string };

type RegisteredRuntimeOptions = VykorDaemonOptions & {
  deferBackgroundActivation: boolean;
};

export interface RegisteredDaemonOptions extends Pick<
  VykorDaemonOptions,
  | "allowedOrigins" | "host" | "outsideProjectWorkspaceRoot" | "channelsWorkspaceRoot" | "port"
  | "pluginWorker"
  | "enableDesktopBrowser" | "enableBrowserDeveloper"
> {
  launcher: "desktop" | "cli";
  version: string;
  initialToken?: string;
  supervised?: boolean;
  baseDataDirectory?: string;
  signal?: AbortSignal;
  shouldStart?: () => Promise<boolean>;
  start?: (options: RegisteredRuntimeOptions) => Promise<RegisteredRuntime>;
  /** One-time reply over the parent Desktop process's inherited startup channel. */
  computerPairing?: { token: string; publish: (registration: DaemonRegistry) => void };
}

/** Holds the fixed registry for the entire lifetime of an independent local daemon. */
export async function runRegisteredDaemon(options: RegisteredDaemonOptions): Promise<void> {
  const host = options.host ?? "127.0.0.1";
  if (!["127.0.0.1", "localhost", "::1"].includes(host.toLowerCase())) {
    throw new Error("The shared registered daemon requires a loopback listener.");
  }
  if (options.initialToken !== undefined && !options.initialToken.trim()) {
    throw new Error("The shared registered daemon requires a non-empty token.");
  }
  const base = resolve(options.baseDataDirectory ?? getDataDir());
  const channelsWorkspaceRoot = options.channelsWorkspaceRoot ?? getChannelsDir();
  const registryPath = join(base, "daemon", "registry.json");
  const statePath = dataLocationFile(base);
  const start = options.start ?? startVykorDaemon;
  const computerPairing = options.launcher === "desktop" && options.supervised === false && !options.baseDataDirectory
    ? options.computerPairing : undefined;
  let current: OpenedRuntime | undefined;
  let published: DaemonRegistry | undefined;
  let stopping = false;
  let dataDirectoryChanged = false;
  let initialDataDirectory: string | undefined;
  let ownerError: Error | undefined;
  let finish!: (error?: Error) => void;
  const stopped = new Promise<Error | undefined>((resolveStop) => {
    finish = (error) => {
      stopping = true;
      resolveStop(error);
    };
  });
  const stop = () => finish();

  if (options.signal?.aborted) return;
  if (options.signal) options.signal.addEventListener("abort", stop, { once: true });
  else {
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  }
  let releaseOwner: (() => Promise<void>) | undefined;
  try {
    // Direct product callers also retain ownership through later process exit writes.
    if (!options.baseDataDirectory) await acquireDataRootWriter({ homeDir: getInitializedDataRootInputs()?.homeDir ?? dataRootHome(), dataRoot: getDataRoot(), kind: "daemon" });
    await mkdir(dirname(registryPath), { recursive: true });
    releaseOwner = await waitForOwnership();
    if (!releaseOwner || stopping) return;
    if (options.shouldStart && !await options.shouldStart()) return;

    const saved = await readDataLocationState(statePath);
    if (!options.baseDataDirectory) {
      const selected = saved?.location;
      const canonical = defaultDataLocation(base);
      if (selected && (selected.directory !== canonical.directory || selected.storePath !== canonical.storePath)) throw new Error("旧数据位置需要通过 data-root migrate 导入；不会创建另一份空数据库。");
    }
    const location = (options.baseDataDirectory ? saved?.location : undefined) ?? defaultDataLocation(base);

    if (!stopping) {
      current = await open(location, {
        token: options.initialToken,
        fileMustExist: Boolean(saved),
        desktopComputerToken: computerPairing?.token,
      });
    }
    if (current && !stopping) {
      if (options.shouldStart && !await options.shouldStart()) return;
      if (!stopping) await publish(current, computerPairing?.publish);
    }
    const error = await stopped;
    if (error) throw error;
  } finally {
    options.signal?.removeEventListener("abort", stop);
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
    try {
      await current?.server.close();
    } finally {
      try {
        if (published) clearMatchingDaemonRegistry(published, registryPath);
      } finally {
        if (dataDirectoryChanged) {
          if (initialDataDirectory === undefined) delete process.env.VYKOR_DATA_DIR;
          else process.env.VYKOR_DATA_DIR = initialDataDirectory;
        }
        if (!ownerError) await releaseOwner?.();
      }
    }
  }

  async function waitForOwnership(): Promise<(() => Promise<void>) | undefined> {
    const retryUntil = Date.now() + 12_000;
    while (!stopping) {
      let release: (() => Promise<void>) | undefined;
      try {
        release = await acquireRegistryLease(registryPath, "owner", (error) => {
          ownerError = error;
          finish(error);
        });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ELOCKED") throw error;
        if (!options.supervised && (liveRegistryPid() !== undefined || Date.now() >= retryUntil)) throw error;
      }
      if (release) {
        try {
          const livePid = liveRegistryPid();
          if (livePid === undefined) return release;
          if (!options.supervised) throw new Error(`Registry is still owned by daemon process ${livePid}.`);
        } catch (error) {
          await release();
          throw error;
        }
        await release();
      }
      await sleep(500);
    }
  }

  function liveRegistryPid(): number | undefined {
    const existing = readDaemonRegistry(registryPath);
    if (existing === undefined) return undefined;
    if (!existing || !Number.isSafeInteger(existing.pid) || existing.pid <= 0) {
      throw new Error(`Invalid daemon registry: ${registryPath}`);
    }
    return daemonPidAlive(existing.pid) ? existing.pid : undefined;
  }

  async function open(
    location: RegisteredDataLocation,
    { token = createBearerToken(), fileMustExist = true, desktopComputerToken }:
      { token?: string; fileMustExist?: boolean; desktopComputerToken?: string } = {},
  ): Promise<OpenedRuntime> {
    if (ownerError) throw ownerError;
    // An explicit embedded runtime can set a fixed directory for its lifetime.
    if (options.baseDataDirectory) {
      if (!dataDirectoryChanged) initialDataDirectory = process.env.VYKOR_DATA_DIR;
      dataDirectoryChanged = true;
      process.env.VYKOR_DATA_DIR = location.directory;
    }
    const hostToken = createBearerToken();
    const runtime = await start({
      hostToken,
      host,
      port: options.port ?? 0,
      token,
      storePath: location.storePath,
      storeFileMustExist: fileMustExist,
      version: options.version,
      executionSurface: "desktop_managed",
      enableDesktopBrowser: options.enableDesktopBrowser,
      pluginWorker: options.pluginWorker,
      enableBrowserDeveloper: options.enableBrowserDeveloper,
      ...(desktopComputerToken ? { desktopComputerToken } : {}),
      ...(options.allowedOrigins ? { allowedOrigins: options.allowedOrigins } : {}),
      ...(options.outsideProjectWorkspaceRoot
        ? { outsideProjectWorkspaceRoot: options.outsideProjectWorkspaceRoot } : {}),
      channelsWorkspaceRoot,
      deferBackgroundActivation: true,
    });
    if (resolve(runtime.server.store.path) !== location.storePath) {
      await runtime.server.close();
      throw new Error("后台打开的数据库与选择的位置不一致。");
    }
    return { ...runtime, token, hostToken };
  }

  async function publish(runtime: OpenedRuntime, paired?: (registration: DaemonRegistry) => void): Promise<void> {
    if (ownerError) throw ownerError;
    await runtime.server.application.activateBackgroundWork?.();
    const entry = createDaemonRegistryEntry({
      url: runtime.listen.url,
      pid: process.pid,
      token: runtime.token,
      hostToken: runtime.hostToken,
      storePath: runtime.server.store.path,
      version: options.version,
      executionSurface: options.launcher === "desktop" ? "desktop_managed" : "cli_advanced",
      launcher: options.launcher,
      supervised: options.supervised ?? false,
    });
    writeDaemonRegistry(entry, registryPath);
    published = entry;
    paired?.(entry);
    if (options.launcher === "cli") console.log(`[daemon] listening ${entry.url}`);
  }
}

export async function isWindowsDaemonServiceEnabled(): Promise<boolean> {
  if (process.platform !== "win32" || !await shouldStartManagedDaemon()) return false;
  const state = (await readSystemServiceStatus()).detail;
  return state === "ready" || state === "running" || state === "queued";
}

function readSystemServiceStatus() {
  return new DaemonSystemService({
    invocation: { command: process.execPath, args: [], cwd: process.cwd() },
  }).statusAsync();
}
