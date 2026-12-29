import { isDeepStrictEqual } from "node:util";
import { AsyncLocalStorage } from "node:async_hooks";
import { pathToFileURL } from "node:url";
import { computePluginBehaviorDigest } from "../installation/cache.js";
import type { ServiceMethod } from "@vykor/plugin-contracts/manifest";
import type { ResolvedEntry } from "../manifest/services.js";

const codes = ["invalid", "unavailable", "forbidden", "incompatible", "cancelled", "timeout", "cycle"] as const;
export type Code = typeof codes[number];

export function fault(code: Code, message: string = code) {
  return Object.assign(new Error(message), { code });
}

export function errorCode(error: unknown, fallback: Code = "unavailable"): Code {
  const code = (error as { code?: Code })?.code;
  return code && codes.includes(code) ? code : fallback;
}

export function cancelled(signal: AbortSignal) {
  return fault(errorCode(signal.reason, "cancelled"));
}

/** Stop waiting immediately, including when a plugin ignores its signal. */
export function until<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = () => reject(cancelled(signal));
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

// Check before serialization as well as on receipt. IPC can erase prototypes.
export function copyFields(shape: ServiceMethod["input"], value: unknown): Record<string, string | boolean> {
  if (!value || typeof value !== "object" ||
      ![null, Object.prototype].includes(Object.getPrototypeOf(value)) ||
      Reflect.ownKeys(value).length !== Object.keys(shape).length) throw fault("invalid");
  const result: Record<string, string | boolean> = {};
  let bytes = 0;
  for (const [key, type] of Object.entries(shape)) {
    const field = Object.getOwnPropertyDescriptor(value, key)?.value;
    if (typeof field !== (type === "boolean" ? "boolean" : "string")) throw fault("invalid");
    bytes += Buffer.byteLength(key) + (typeof field === "string" ? Buffer.byteLength(field) : 1);
    if (bytes > 65536) throw fault("invalid");
    result[key] = field;
  }
  return result;
}

export function copyResult(type: ServiceMethod["output"], result: unknown) {
  if (typeof type === "object") return copyFields(type, result);
  return copyFields({ result: type }, { result }).result;
}

export interface Control {
  /** Assigned at dispatch. Never taken from a remote message. */
  caller?: string;
  subscription?: string;
  cleanup?: boolean;
  signal: AbortSignal;
  deadline: number;
}
export type ProxyMethod = (input: unknown, options?: { signal?: AbortSignal }) => Promise<unknown>;
export interface Reference {
  timeoutMs?: number;
  token: string;
  methods: string[];
}

export type ExtensionSnapshot = Record<string, readonly unknown[]>;
export interface InstanceInfo extends ResolvedEntry {
  extensions?: ExtensionSnapshot;
  plugin: { id: string; name: string; version: string };
  generation: string;
  root: string;
  digest: string;
  path: string;
  refs: Record<string, Reference>;
}

export interface Bridge {
  call(token: string, method: string, input: unknown, options: Partial<Control>): Promise<unknown>;
  watch(id: number, enabled: boolean): void;
  lost(): void;
  emit?(id: string, frame: StateFrame): void;
}

export interface Runtime {
  activate(): Promise<void>;
  invoke(alias: string, method: string, input: unknown, control: Control): Promise<unknown>;
  update(alias: string, ref?: Reference): void;
  updateExtensions?(snapshot: ExtensionSnapshot): void;
  unsubscribe?(id: string): void;
  dispose(graceful?: boolean): Promise<number>;
  pid?: number;
}

export interface StateFrame { revision: number; value: unknown }
type StateReader = (input: unknown, controls: {
  signal: AbortSignal; update(revision: number, value: unknown): void;
}) => StateFrame | Promise<StateFrame>;

type Implementation = (input: unknown, options: { signal: AbortSignal }) => unknown;
type Watcher = (available: boolean) => void;

export interface BuiltinContext {
  deps: Record<string, Record<string, ProxyMethod>>;
  provide(alias: string, implementation: Record<string, Implementation>): void;
  onDispose(fn: () => unknown): void;
  signal: AbortSignal;
}

export function localRuntime(info: InstanceInfo, bridge: Bridge, builtin?: (context: BuiltinContext) => unknown): Runtime {
  const lifetime = new AbortController();
  const current = new AsyncLocalStorage<Control>();
  const services = new Map<string, Map<string, Implementation>>();
  const cleanup: (() => unknown)[] = [];
  const readers = new Map<string, StateReader>();
  const subscriptions = new Map<string, AbortController>();
  const watchers = new Map<number, { alias: string; notify: Watcher }>();
  const extensionWatchers = new Map<number, { point: string; notify(items: unknown[]): void }>();
  let serial = 0;
  let registering = true;
  let failed = false;

  function dependency(alias: string) {
    const ref = info.refs[alias];
    if (!ref || (lifetime.signal.aborted && !current.getStore()?.cleanup)) return undefined;
    const methods = info.inject[alias]!.methods;
    return Object.freeze(Object.fromEntries(ref.methods.map(method => {
      const call: ProxyMethod = async (value, options) => {
        const parent = current.getStore();
        if (lifetime.signal.aborted && !parent?.cleanup) throw fault("unavailable");
        const input = copyFields(methods[method]!.input, value);
        const signal = parent && options?.signal
          ? AbortSignal.any([options.signal, parent.signal]) : parent?.signal ?? options?.signal;
        const deadline = parent?.deadline ?? (ref.timeoutMs ? Date.now() + ref.timeoutMs : undefined);
        return bridge.call(ref.token, method, input, { signal, deadline, cleanup: parent?.cleanup });
      };
      return [method, call];
    })));
  }

  const deps = Object.create(null);
  for (const alias of Object.keys(info.inject)) {
    Object.defineProperty(deps, alias, { enumerable: true, get: () => dependency(alias) });
  }

  function provide(alias: string, implementation: Record<string, Implementation>) {
    if (!registering || lifetime.signal.aborted) throw fault("invalid");
    const offer = Object.hasOwn(info.provides, alias) && info.provides[alias];
    if (!offer || services.has(alias) || !implementation ||
        Reflect.ownKeys(implementation).length !== Object.keys(offer.methods).length) {
      failed = true;
      throw fault("invalid");
    }
    const table = new Map<string, Implementation>();
    for (const method of Object.keys(offer.methods)) {
      const fn = Object.getOwnPropertyDescriptor(implementation, method)?.value;
      if (typeof fn !== "function") {
        failed = true;
        throw fault("invalid");
      }
      table.set(method, fn.bind(implementation));
    }
    services.set(alias, table);
  }

  function watch(alias: string, notify: Watcher) {
    if (!Object.hasOwn(info.inject, alias) || lifetime.signal.aborted) throw fault("forbidden");
    const id = ++serial;
    watchers.set(id, { alias, notify });
    bridge.watch(id, true);
    const stop = () => { if (watchers.delete(id)) bridge.watch(id, false); };
    try { notify(!!info.refs[alias]); } catch (err) { stop(); throw err; }
    return stop;
  }

  const ctx = Object.freeze({
    plugin: Object.freeze(info.plugin), deps: Object.freeze(deps), provide,
    extensions: Object.freeze({
      watch(point: string, notify: (items: unknown[]) => void) {
        const snapshot = info.extensions;
        if (!snapshot || !Object.hasOwn(snapshot, point) || lifetime.signal.aborted) throw fault("forbidden");
        const id = ++serial;
        extensionWatchers.set(id, { point, notify });
        bridge.watch(id, true);
        const off = () => { if (extensionWatchers.delete(id)) bridge.watch(id, false); };
        try { notify(structuredClone([...snapshot[point]!])); } catch (error) { off(); throw error; }
        return off;
      },
    }),
    state: Object.freeze({
      provide(alias: string, method: string, read: StateReader) {
        const key = alias + "/" + method;
        if (!registering || !Object.hasOwn(info.provides, alias) ||
            !Object.hasOwn(info.provides[alias]!.methods, method) || readers.has(key) ||
            typeof read !== "function") throw fault("invalid");
        readers.set(key, read);
      },
    }),
    services: Object.freeze({ watch }), signal: lifetime.signal,
    onDispose(fn: () => unknown) {
      if (lifetime.signal.aborted || typeof fn !== "function") throw fault("invalid");
      cleanup.push(fn);
    },
  });

  return {
    async activate() {
      try {
        if (builtin) {
          await builtin(ctx);
        } else {
          if (await computePluginBehaviorDigest(info.root) !== info.digest) throw fault("incompatible");
          if (lifetime.signal.aborted) throw fault("unavailable");
          const url = pathToFileURL(info.path);
          url.searchParams.set("instance", info.generation);
          const module = await import(/* @vite-ignore */ url.href);
          if (lifetime.signal.aborted) throw fault("unavailable");
          if (typeof module.activate !== "function") throw fault("invalid");
          await module.activate(ctx);
        }
        if (failed || services.size !== Object.keys(info.provides).length) throw fault("invalid");
      } finally {
        registering = false;
      }
    },
    async invoke(alias, method, input, control) {
      const fn = services.get(alias)?.get(method);
      if (!fn || registering || lifetime.signal.aborted) throw fault("unavailable");
      const id = control.subscription;
      if (id) {
        const read = readers.get(alias + "/" + method);
        if (!read || subscriptions.has(id)) throw fault("unavailable");
        const controller = new AbortController();
        subscriptions.set(id, controller);
        const output = info.provides[alias]!.methods[method]!.output;
        const update = (revision: number, value: unknown) => {
          if (!controller.signal.aborted) bridge.emit?.(id, { revision, value: copyResult(output, value) });
        };
        try {
          const snapshot = await current.run(control, () => read(input, { signal: controller.signal, update }));
          return { revision: snapshot.revision, value: copyResult(output, snapshot.value) };
        } catch (error) {
          subscriptions.delete(id);
          controller.abort();
          throw error;
        }
      }
      const result = await current.run(control, () => fn(input, { signal: control.signal }));
      return copyResult(info.provides[alias]!.methods[method]!.output, result);
    },
    unsubscribe(id) {
      const pending = subscriptions.get(id);
      subscriptions.delete(id);
      pending?.abort();
    },
    updateExtensions(snapshot) {
      if (lifetime.signal.aborted) return;
      const previous = info.extensions;
      info.extensions = snapshot;
      for (const [id, { point, notify }] of [...extensionWatchers]) {
        if (!extensionWatchers.has(id) || isDeepStrictEqual(previous?.[point], snapshot[point])) continue;
        try { notify(structuredClone([...(snapshot[point] ?? [])])); } catch { /* Isolate observers. */ }
      }
    },
    update(alias, ref) {
      if (ref) info.refs[alias] = ref;
      else delete info.refs[alias];
      for (const [id, watcher] of [...watchers]) {
        if (watcher.alias === alias && watchers.has(id)) {
          try { watcher.notify(!!ref); } catch { /* A watcher cannot block other notifications. */ }
        }
      }
    },
    async dispose(graceful) {
      lifetime.abort();
      services.clear();
      for (const controller of subscriptions.values()) controller.abort();
      subscriptions.clear();
      let errors = 0;
      for (const fn of cleanup.reverse()) {
        const controller = new AbortController();
        const { signal } = controller;
        const timer = setTimeout(() => controller.abort(fault("timeout")), 1000);
        try {
          const task = current.run({ signal, deadline: Date.now() + 1000, cleanup: graceful },
            () => Promise.resolve().then(fn));
          await until(task, signal);
        } catch {
          errors++;
        } finally {
          clearTimeout(timer);
          controller.abort();
        }
      }
      for (const id of watchers.keys()) bridge.watch(id, false);
      watchers.clear();
      for (const id of extensionWatchers.keys()) bridge.watch(id, false);
      extensionWatchers.clear();
      return errors;
    },
  };
}
