import { watchState } from "./state.js";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { assertCompatible, type VerifiedPackage, type ResolvedContract } from "../manifest/services.js";
import {
  cancelled, copyFields, copyResult, errorCode, fault, localRuntime, until,
  type BuiltinContext, type Control, type ExtensionSnapshot, type InstanceInfo, type ProxyMethod, type Runtime, type Bridge, type StateFrame,
} from "./context.js";

interface TemporaryService {
  generation: string;
  offer: ResolvedContract;
  invoke(method: string, input: unknown, signal: AbortSignal): Promise<unknown>;
}

interface Grant {
  temporary?: TemporaryService;
  from: string;
  alias: string;
  to: string;
  service: string;
  methods: string[];
  token: string;
  approval: string;
  lifetime: AbortController;
}

interface Instance {
  generation: string;
  id: string;
  lifetime: AbortController;
  ready: Promise<void>;
  published: boolean;
  cleanup?: AbortController;
  graceful?: boolean;
  external: boolean;
  required: Set<Instance>;
  acquired: Set<Instance>;
  waiting: Map<Instance, number>;
  watches: Set<number>;
  streams: Map<string, { emit(frame: StateFrame): void; lost(): void }>;
  runtime?: Runtime;
  stopping?: Promise<void>;
  releasing?: Promise<void>;
}

export interface KernelEvent {
  phase: "dispatch" | "activate" | "dispose" | "disconnect";
  plugin: string;
  instance: string;
  requestId?: string;
  contract?: string;
  method?: string;
  durationMs: number;
  error?: string;
}

export interface KernelOptions {
  onEvent?(event: KernelEvent): void;
  changed?(): void;
  onCrash?(id: string): void;
  plugins: VerifiedPackage[];
  allowed?(builtin: boolean): boolean;
  canStart?(id: string): boolean;
  resolveMessage?: (ref: string, binding: Readonly<Pick<Grant, "from" | "alias" | "to" | "service">>) => string | undefined;
  onStart?: (id: string) => void;
  launch?: (info: InstanceInfo, bridge: Bridge) => Runtime;
  timeoutMs?: number | ((target: string) => number | undefined);
}

function safeError(error: unknown) {
  const code = errorCode(error);
  return code === "cycle" && error instanceof Error && /^cycle: [a-z0-9. >-]+$/.test(error.message)
    ? fault(code, error.message) : fault(code);
}

function cyclePath(node: Instance, goal: Instance, seen = new Set<Instance>()): string[] | undefined {
  if (node === goal) return [goal.id];
  if (seen.has(node)) return;
  seen.add(node);
  for (const next of node.waiting.keys()) {
    const path = cyclePath(next, goal, seen);
    if (path) return [node.id, ...path];
  }
}

/** One host-owned directory. Only the host may supply packages, placement or bindings. */
export class PluginKernel {
  private readonly extensions = new Map<string, ExtensionSnapshot>();
  private readonly builtins = new Map<string, (ctx: BuiltinContext) => unknown>();
  private readonly packages = new Map<string, VerifiedPackage>();
  private readonly grants = new Map<string, Grant>();
  private readonly clients = new Map<string, Grant>();
  private readonly instances = new Map<string, Instance>();
  private readonly draining = new Map<string, number>();
  private readonly pending = new Map<string, number>();
  private requests = 0;
  private cleanupErrors = 0;
  private closed = false;

  constructor(private readonly options: KernelOptions) {
    for (const plugin of options.plugins) this.register(plugin);
  }

  register(plugin: VerifiedPackage) {
    if (!plugin.service || this.closed || this.packages.has(plugin.manifest.id)) throw fault("invalid");
    this.packages.set(plugin.manifest.id, plugin);
  }

  /** Only the host supplies bundled code. A package cannot select this loader. */
  registerBuiltin(id: string, version: string, entry: Omit<NonNullable<VerifiedPackage["service"]>, "path">,
    activate: (ctx: BuiltinContext) => unknown) {
    this.register({
      manifest: { id, name: id, version, schemaVersion: 3, components: {} }, root: "", digest: "", desktop: undefined,
      views: {}, service: { ...entry, path: "" },
    });
    this.builtins.set(id, activate);
  }

  unregister(id: string) {
    if (this.instances.has(id) || [...this.grants.values()].some(g => g.from === id || g.to === id)) throw fault("unavailable");
    this.packages.delete(id);
    this.builtins.delete(id);
    this.extensions.delete(id);
  }

  updateExtensions(id: string, snapshot: ExtensionSnapshot) {
    if (isDeepStrictEqual(this.extensions.get(id), snapshot)) return;
    this.extensions.set(id, snapshot);
    this.instances.get(id)?.runtime?.updateExtensions?.(snapshot);
  }

  status(id: string) {
    const instance = this.instances.get(id);
    return instance && { ready: instance.published, pid: instance.runtime?.pid, generation: instance.generation,
      busy: !instance.published || this.pending.has(id) || instance.streams.size > 0 ||
        [...this.instances.values()].some(other => other.required.has(instance)) };
  }

  async waitForExit(id: string) {
    const instance = this.instances.get(id);
    await (instance?.stopping ?? instance?.releasing);
  }

  start(id: string) {
    if (this.draining.has(id)) throw fault("unavailable");
    this.entry(id);
    return this.acquire(id, undefined, false).then(() => {});
  }

  private entry(id: string) {
    const service = this.packages.get(id)?.service;
    if (!service || this.closed) throw fault("unavailable");
    return service;
  }

  private offer(to: string, service: string): ResolvedContract {
    const offers = this.entry(to).provides;
    if (!Object.hasOwn(offers, service)) throw fault("unavailable");
    return offers[service]!;
  }

  grant(from: string, alias: string, to: string, service: string) {
    const needs = this.entry(from).inject;
    if (!Object.hasOwn(needs, alias) || this.grants.has(from + "/" + alias)) throw fault("forbidden");
    const need = needs[alias]!;
    assertCompatible(need, this.offer(to, service));
    const binding = { from, alias, to, service, methods: [...need.requested], approval: randomUUID(), token: randomUUID(), lifetime: new AbortController() };
    this.grants.set(from + "/" + alias, binding);
    this.instances.get(from)?.runtime?.update(alias, this.reference(binding));
  }

  async revoke(from: string, alias: string) {
    const key = from + "/" + alias;
    const grant = this.grants.get(key);
    if (!grant) return;
    this.grants.delete(key);
    grant.lifetime.abort(fault("forbidden"));
    this.instances.get(from)?.runtime?.update(alias);
    if (!this.closed && !this.entry(from).inject[alias]?.optional) await this.stop(from);
  }

  /** Explicit host approval for a single outside caller. No plugin receives this function. */
  connect(from: string, to: string, service: string, methods: string[], onDisconnect?: () => void,
    temporary?: TemporaryService): Record<string, ProxyMethod> {
    const offer = temporary?.offer ?? this.offer(to, service);
    if (this.clients.has(from) || this.packages.has(from) || !methods.length ||
        methods.some(method => !Object.hasOwn(offer.methods, method))) throw fault("forbidden");
    const grant = { from, to, temporary, alias: service, service, methods: [...methods], approval: randomUUID(), token: randomUUID(), lifetime: new AbortController() };
    this.clients.set(from, grant);
    if (onDisconnect) grant.lifetime.signal.addEventListener("abort", onDisconnect, { once: true });
    return Object.freeze(Object.fromEntries(methods.map(method => [method,
      (input: unknown, options?: { signal?: AbortSignal }) => this.dispatch(grant, method, input, { signal: options?.signal }),
    ])));
  }

  disconnect(from: string) {
    const client = this.clients.get(from);
    this.clients.delete(from);
    client?.lifetime.abort(fault("forbidden"));
  }

  private timeout(target: string) {
    const { timeoutMs } = this.options;
    return typeof timeoutMs === "function" ? timeoutMs(target) : timeoutMs;
  }

  private reference(grant: Grant) {
    return { token: grant.token, methods: [...grant.methods], timeoutMs: this.timeout(grant.to) };
  }

  subscribe(from: string, alias: string, method: string, input: unknown,
    notify: (frame: StateFrame) => void, stopped: (code: string) => void) {
    const key = from + "/" + alias;
    const original = this.grants.get(key);
    if (!original || !original.methods.includes(method)) throw fault("forbidden");
    const data = copyFields(this.offer(original.to, original.service).methods[method]!.input, input);
    return watchState(async (signal, emit, lost) => {
      const grant = this.grants.get(key);
      if (!grant || grant.approval !== original.approval) throw fault("forbidden");
      return await this.dispatch(grant, method, data, { signal }, undefined, { emit, lost }) as StateFrame;
    }, notify, stopped);
  }

  private async dispatch(grant: Grant, method: string, input: unknown, options: Partial<Control>, source?: Instance,
    watch?: { emit(frame: StateFrame): void; lost(): void }) {
    if (grant.lifetime.signal.aborted) throw cancelled(grant.lifetime.signal);
    if (!source && this.draining.has(grant.to)) throw fault("unavailable");
    const cleanup = options.cleanup && source?.cleanup;
    if (options.cleanup) {
      const provider = this.instances.get(grant.to);
      if (!provider?.published || !source?.acquired.has(provider)) throw fault("unavailable");
    }
    if (!grant.methods.includes(method) || (source && (this.instances.get(source.id) !== source ||
        source.id !== grant.from || (source.lifetime.signal.aborted && !cleanup)))) throw fault("forbidden");
    const offer = grant.temporary?.offer ?? this.offer(grant.to, grant.service);
    const shape = offer.methods[method]!;
    const value = copyFields(shape.input, input);
    const keys = new Map<string, string>();
    const checkResources = () => {
      if (this.options.allowed?.(this.builtins.has(grant.to)) === false) throw fault("forbidden");
      for (const [field, type] of Object.entries(shape.input)) {
        if (type !== "visibleMessage") continue;
        const ref = keys.get(field) ?? value[field] as string;
        const key = this.options.resolveMessage?.(ref, grant);
        if (!key || (keys.has(field) && key !== value[field])) throw fault("forbidden");
        keys.set(field, ref);
        value[field] = key;
      }
    };
    checkResources();
    const deadline = Math.min(options.deadline ?? Infinity, Date.now() + (this.timeout(grant.to) ?? 10000));
    if (!Number.isSafeInteger(deadline) || deadline <= Date.now()) throw fault("timeout");
    const timer = new AbortController();
    const timeout = setTimeout(() => timer.abort(fault("timeout")), deadline - Date.now());
    const signals = [grant.lifetime.signal, timer.signal];
    if (options.signal) signals.push(options.signal);
    if (source) signals.push(cleanup ? cleanup.signal : source.lifetime.signal);
    const signal = AbortSignal.any(signals);
    const requestId = randomUUID(), started = Date.now();
    let instance = "", failure: string | undefined;
    this.requests++;
    this.pending.set(grant.to, (this.pending.get(grant.to) ?? 0) + 1);
    this.options.changed?.();
    try {
      if (signal.aborted) throw cancelled(signal);
      if (grant.temporary) {
        instance = grant.temporary.generation;
        const result = await until(grant.temporary.invoke(method, copyFields(shape.input, value), signal), signal);
        if (signal.aborted) throw cancelled(signal);
        if (deadline <= Date.now()) throw fault("timeout");
        checkResources();
        return copyResult(shape.output, result);
      }
      const acquiring = this.acquire(grant.to, source, false);
      instance = this.instances.get(grant.to)?.generation ?? "";
      const target = await until(acquiring, signal);
      const execution = AbortSignal.any([signal, target.lifetime.signal]);
      if (execution.aborted) throw cancelled(execution);
      if (deadline <= Date.now()) throw fault("timeout");
      checkResources();
      const args = copyFields(shape.input, value);
      const subscription = watch && randomUUID();
      const validate = (raw: unknown) => {
        const frame = raw as StateFrame;
        if (!Number.isSafeInteger(frame?.revision) || frame.revision < 0) throw fault("invalid");
        checkResources();
        return { revision: frame.revision, value: copyResult(shape.output, frame.value) };
      };
      if (subscription && watch) {
        const stream = {
          emit: (frame: StateFrame) => {
            if (execution.aborted || !target.published) return;
            try { watch.emit(validate(frame)); } catch { watch.lost(); }
          },
          lost: watch.lost,
        };
        target.streams.set(subscription, stream);
        options.signal!.addEventListener("abort", () => {
          if (target.streams.delete(subscription)) target.runtime?.unsubscribe?.(subscription);
          this.options.changed?.();
        }, { once: true });
      }
      const result = await until(target.runtime!.invoke(grant.service, method, args,
        { signal: execution, deadline, caller: grant.from, subscription, cleanup: options.cleanup }), execution);
      if (execution.aborted) throw cancelled(execution);
      if (deadline <= Date.now()) throw fault("timeout");
      checkResources();
      return watch ? validate(result) : copyResult(shape.output, result);
    } catch (error) {
      failure = errorCode(error);
      if (failure === "timeout") timer.abort(fault("timeout"));
      throw safeError(error);
    } finally {
      clearTimeout(timeout);
      this.requests--;
      const count = this.pending.get(grant.to)! - 1;
      if (count) this.pending.set(grant.to, count);
      else this.pending.delete(grant.to);
      this.options.changed?.();
      this.options.onEvent?.({ phase: "dispatch", plugin: grant.to, instance, requestId,
        contract: offer.contract,
        method, durationMs: Date.now() - started, error: failure });
    }
  }

  private async acquire(id: string, source: Instance | undefined, required: boolean): Promise<Instance> {
    let target = this.instances.get(id);
    if (this.closed || target?.stopping || target?.releasing) throw fault("unavailable");
    if (!target) {
      if (this.draining.has(id) || this.options.canStart?.(id) === false) throw fault("unavailable");
      const instance: Instance = {
        id, generation: randomUUID(), lifetime: new AbortController(), ready: Promise.resolve(), published: false,
        external: false, required: new Set(), acquired: new Set(), waiting: new Map(), watches: new Set(), streams: new Map(),
      };
      this.instances.set(id, instance);
      const started = Date.now();
      const report = (error?: string) => this.options.onEvent?.({ phase: "activate", plugin: id,
        instance: instance.generation, durationMs: Date.now() - started, error });
      instance.ready = Promise.resolve().then(() => this.activate(instance)).then(() => {
        report();
        this.options.changed?.();
      }).catch(async error => {
        report(errorCode(error));
        if (!instance.stopping) await this.release(instance, true);
        throw error;
      });
      target = instance;
    }
    if (!source) target.external = true;
    if (source && !target.published) {
      const path = cyclePath(target, source);
      if (path) throw fault("cycle", "cycle: " + [...path, id].join(" -> "));
      source.waiting.set(target, (source.waiting.get(target) ?? 0) + 1);
    }
    if (source && required) source.required.add(target);
    if (source) source.acquired.add(target);
    try {
      await target.ready;
      if (!target.published || target.stopping) throw fault("unavailable");
      return target;
    } finally {
      if (source) {
        const remaining = (source.waiting.get(target) ?? 0) - 1;
        if (remaining > 0) source.waiting.set(target, remaining);
        else source.waiting.delete(target);
      }
    }
  }

  private async activate(instance: Instance) {
    const { id, lifetime } = instance;
    const pkg = this.packages.get(id)!;
    const service = this.entry(id);
    for (const [alias, need] of Object.entries(service.inject)) {
      if (need.optional) continue;
      const grant = this.grants.get(id + "/" + alias);
      if (!grant) {
        const available = [...this.packages.values()].some(p =>
          Object.values(p.service!.provides).some(c => c.contract === need.contract));
        throw fault(available ? "forbidden" : "unavailable");
      }
      await this.acquire(grant.to, instance, true);
      if (lifetime.signal.aborted || grant.lifetime.signal.aborted) throw fault("unavailable");
    }
    if (lifetime.signal.aborted) throw fault("unavailable");
    const refs: InstanceInfo["refs"] = {};
    for (const grant of this.grants.values()) {
      if (grant.from === id) refs[grant.alias] = this.reference(grant);
    }
    const { name, version } = pkg.manifest;
    const info = { ...service, extensions: this.extensions.get(id), root: pkg.root, digest: pkg.digest, generation: instance.generation, refs, plugin: { id, name, version } };
    const bridge: Bridge = {
      call: async (token, method, input, options) => {
        const grant = [...this.grants.values()].find(g => g.from === id && g.token === token);
        if (!grant) throw fault("forbidden");
        return this.dispatch(grant, method, input, options, instance);
      },
      emit: (id, frame) => instance.streams.get(id)?.emit(frame),
      watch: (key, enabled) => {
        if (enabled) instance.watches.add(key);
        else instance.watches.delete(key);
      },
      lost: () => {
        if (this.instances.get(id) !== instance || instance.stopping || instance.releasing) return;
        // A lazy provider may take resident consumers down with it.
        const affected = new Set<Instance>();
        const visit = (failed: Instance) => {
          if (!failed.published || affected.has(failed)) return;
          affected.add(failed);
          for (const other of this.instances.values()) {
            if (other.required.has(failed)) visit(other);
          }
        };
        visit(instance);
        this.options.onEvent?.({ phase: "disconnect", plugin: id, instance: instance.generation,
          durationMs: 0, error: "unavailable" });
        void this.stop(id).then(() => {
          for (const failed of affected) this.options.onCrash?.(failed.id);
        }, () => {});
      },
    };
    this.options.onStart?.(id);
    const builtin = this.builtins.get(id);
    instance.runtime = builtin ? localRuntime(info, bridge, builtin) : (this.options.launch ?? localRuntime)(info, bridge);
    await until(instance.runtime.activate(), AbortSignal.any([lifetime.signal, AbortSignal.timeout(10000)]));
    if (lifetime.signal.aborted) throw fault("unavailable");
    instance.published = true;
  }

  private release(instance: Instance, rollback: boolean) {
    // Activation rollback and a concurrent stop share cleanup, including process exit confirmation.
    return instance.releasing ??= Promise.resolve().then(() => this.dispose(instance, rollback));
  }

  private async dispose(instance: Instance, rollback: boolean) {
    instance.published = false;
    instance.lifetime.abort(fault("unavailable"));
    const started = Date.now();
    if (instance.graceful) instance.cleanup = new AbortController();
    try {
      const errors = instance.runtime ? await instance.runtime.dispose(instance.graceful) : 0;
      this.cleanupErrors += errors;
      this.options.onEvent?.({ phase: "dispose", plugin: instance.id, instance: instance.generation,
        durationMs: Date.now() - started, error: errors ? "cleanup_failed" : undefined });
    } catch {
      this.options.onEvent?.({ phase: "dispose", plugin: instance.id, instance: instance.generation,
        durationMs: Date.now() - started, error: "exit_unconfirmed" });
      throw fault("unavailable");
    } finally {
      instance.cleanup?.abort(fault("unavailable"));
    }
    instance.watches.clear();
    if (this.instances.get(instance.id) !== instance) return;
    this.instances.delete(instance.id);
    this.options.changed?.();
    for (const stream of instance.streams.values()) stream.lost();
    instance.streams.clear();
    for (const other of this.instances.values()) other.acquired.delete(instance);
    if (rollback) {
      for (const dep of instance.acquired) {
        if (this.instances.get(dep.id) === dep && !dep.external &&
            ![...this.instances.values()].some(other => other.acquired.has(dep))) {
          // A provider already stopping can itself be waiting for this consumer.
          if (dep.stopping) continue;
          if (!dep.published) await this.stop(dep.id);
          else await this.release(dep, true);
        }
      }
      return;
    }
    for (const [key, grant] of this.grants) {
      if (grant.to !== instance.id) continue;
      grant.lifetime.abort(fault("unavailable"));
      const next = { ...grant, token: randomUUID(), lifetime: new AbortController() };
      this.grants.set(key, next);
      this.instances.get(grant.from)?.runtime?.update(grant.alias, this.reference(next));
    }
    for (const [id, client] of this.clients) {
      if (client.temporary || client.to !== instance.id) continue;
      this.clients.delete(id);
      client.lifetime.abort(fault("unavailable"));
    }
  }

  /** Stop admitting external work. Accepted reads may finish before consumers release their providers. */
  async drain(scope?: string | readonly string[], timeoutMs = 2000, afterStop?: () => Promise<void>) {
    const affected = new Set(typeof scope === "string" ? [scope] : scope ?? this.packages.keys());
    // Set iteration includes every dependent added during this traversal.
    if (scope) for (const provider of affected) {
      for (const grant of this.grants.values()) {
        if (grant.to !== provider || affected.has(grant.from) ||
            this.packages.get(grant.from)?.service?.inject[grant.alias]?.optional) continue;
        affected.add(grant.from);
      }
    }
    for (const key of affected) this.draining.set(key, (this.draining.get(key) ?? 0) + 1);
    try {
      const deadline = Date.now() + timeoutMs;
      while ([...affected].some(key => this.pending.has(key)) && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      const seen = new Set<Instance>();
      const release = async (instance: Instance) => {
        if (seen.has(instance)) return;
        seen.add(instance);
        for (const other of this.instances.values()) {
          if (other.required.has(instance)) await release(other);
        }
        if (this.instances.get(instance.id) === instance) await this.stop(instance.id, true);
      };
      for (const key of affected) {
        const instance = this.instances.get(key);
        if (instance) await release(instance);
      }
      await afterStop?.();
    } finally {
      for (const key of affected) {
        const remaining = this.draining.get(key)! - 1;
        if (remaining) this.draining.set(key, remaining);
        else this.draining.delete(key);
      }
    }
  }

  async stop(id: string, graceful = false): Promise<void> {
    const instance = this.instances.get(id);
    if (!instance) return;
    if (!graceful) {
      instance.graceful = false;
      instance.cleanup?.abort(fault("unavailable"));
    }
    if (instance.stopping) return instance.stopping;
    if (instance.releasing) return instance.releasing;
    instance.graceful = graceful && instance.published;
    instance.published = false;
    instance.stopping = Promise.resolve().then(async () => {
      for (const other of this.instances.values()) {
        if (other.required.has(instance)) await this.stop(other.id);
      }
      await instance.ready.catch(() => {});
      await this.release(instance, false);
    });
    instance.lifetime.abort(fault("unavailable"));
    return instance.stopping;
  }

  async close() {
    this.closed = true;
    for (const id of this.clients.keys()) this.disconnect(id);
    for (const id of this.instances.keys()) await this.stop(id);
    this.grants.clear();
  }

  stats() {
    let services = 0, subscriptions = 0;
    const processes: number[] = [];
    for (const { id, runtime, published, watches, streams } of this.instances.values()) {
      if (published) services += Object.keys(this.packages.get(id)!.service!.provides).length;
      if (runtime?.pid) processes.push(runtime.pid);
      subscriptions += watches.size + streams.size;
    }
    return { services, subscriptions, requests: this.requests, cleanupErrors: this.cleanupErrors, processes };
  }
}
