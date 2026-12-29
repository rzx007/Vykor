import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { BUILTIN_PLUGIN_IDS } from "@vykor/plugin-contracts/manifest";
import { getPluginsDir } from "@vykor/host-config";
import {
  PluginKernel, fault, updateInstalledPluginStore, processRuntime, readInstalledPluginStore, platformContract, verifyInstalledKernelPlugin,
  type PublishPluginInstall, type InstalledPluginRecord, type InstalledPluginStoreV1, type Runtime, type StateFrame,
} from "@vykor/plugins";
import { collectExtensions, createMessageActions, messageActions, type MessageAction } from "./extensions.js";
import { Lifecycle, type LifecycleOptions } from "./lifecycle.js";
import type { PluginAIRequest } from "@vykor/plugin-contracts/desktop";
import { aiService, activePolicy } from "../plugin-ai/policy.js";
import { withoutAIService } from "../plugin-ai/editor.js";
import type { PluginAI } from "../plugin-ai/service.js";
import type { runPluginAssistantTurn } from "../plugin-ai/engine.js";
import { checkBinding, type Mode, GrantStore, identity, isAI, keyOf, type Approval, type Binding, type Installed, type Message } from "./grants.js";

export interface PluginKernelOptions extends LifecycleOptions {
  runAI?: typeof runPluginAssistantTurn;
  pageBridge?: () => boolean;
  messageOrder?: readonly string[];
  worker?: string | URL;
  collaboration?: boolean;
  account: string;
  ownsSession(sessionId: string): boolean;
}

interface DocumentService {
  window: string;
  pluginId: string;
  packageDigest: string;
  targetId: string;
  alias: string;
}
const documentKey = (window: string, plugin: string, view: string, alias: string) =>
  JSON.stringify([window, plugin, view, alias]);

type InvokePage = (method: string, input: unknown, signal: AbortSignal) => Promise<unknown>;
type Actions = ReturnType<typeof createMessageActions>;

export class DaemonPluginKernel {
  private readonly dir = getPluginsDir();
  private readonly catalog = new Map<string, Installed>();
  private readonly active = new Map<string, Approval>();
  private readonly queuedApprovals = new Set<{ key: string }>();
  private readonly clients = new Map<string, { grant: Approval; close(): void }>();
  private readonly messages = new Map<string, { grant: Approval; message: Message; expires: number }>();
  readonly extensions: ReturnType<typeof createMessageActions>;
  private readonly pages = new Map<string, { grant: Approval; window: string; close(): void }>();
  private readonly menus = new Set<Actions>();
  private readonly documents = new Map<string, {
    owner: Installed; generation: string; invoke: InvokePage; retire(): void;
  }>();
  /** Shared only inside the daemon, which composes the built-in services. */
  readonly kernel: PluginKernel;
  private readonly grantStore: GrantStore;
  private queue = Promise.resolve();
  private closed = false;
  private enabled = true;
  private closing = false;
  private readonly lifecycle: Lifecycle;

  constructor(private readonly options: PluginKernelOptions, private readonly globalEnabled: () => boolean,
    private readonly belongs: (message: Message) => boolean,
    private readonly ai: PluginAI) {
    this.extensions = createMessageActions(item => !!this.pageGrant(item), options.messageOrder);
    this.grantStore = new GrantStore(join(this.dir, "kernel"), options.account);
    this.kernel = new PluginKernel({
      plugins: [],
      timeoutMs: target => isAI(target) || [...this.active.values()].some(grant =>
        !grant.view && grant.from === target && isAI(grant.to)) ? 90_000 : undefined,
      onEvent: event => { this.lifecycle.record(event); this.refreshActions(); },
      onCrash: id => { this.lifecycle.crashed(id); this.refreshActions(); },
      canStart: id => this.lifecycle.canStart(id),
      changed: () => this.lifecycle.changed(),
      allowed: builtin => builtin ? !this.closed : this.allowed(),
      launch: (info, bridge) => {
        if (info.plugin.id === BUILTIN_PLUGIN_IDS.storage) return this.storage();
        if (isAI(info.plugin.id)) return this.aiRuntime();
        if (!options.worker) throw fault("unavailable");
        return processRuntime(info, bridge, { worker: options.worker });
      },
      resolveMessage: (ref, binding) => {
        const item = this.messages.get(ref);
        if (!item || item.expires <= Date.now() || this.active.get(keyOf(item.grant)) !== item.grant ||
            (item.grant.view ? this.pages.get(binding.from)?.grant !== item.grant || binding.from !== ref
              : keyOf(binding) !== keyOf(item.grant)) ||
            !this.owns(item.message)) return;
        return this.grantStore.resource(item.grant.provider, item.message);
      },
    });
    this.lifecycle = new Lifecycle(this.kernel, this.catalog, this.grantStore, () => this.allowed() && !this.closing, options);
  }

  private allowed() { return !this.closed && this.enabled && this.globalEnabled(); }
  private owns(message: Message) { return this.options.ownsSession(message.sessionId) && this.belongs(message); }

  private aiRuntime(): Runtime {
    return {
      async activate() {}, update() {}, async dispose() { return 0; },
      invoke: async (_alias, method, input, control) => {
        if (!control.caller || control.cleanup || control.subscription || !this.allowed() || this.closing)
          throw fault("forbidden");
        const page = this.pages.get(control.caller);
        const owner = this.catalog.get(page?.grant.from ?? control.caller);
        const policy = owner?.ai;
        if (!owner || !policy || (!page && !policy.background)) throw fault("forbidden");
        const id = identity(owner);
        return this.ai.invoke({ policy, system: owner.pkg.assistant?.systemPrompt,
          location: key => this.grantStore.location(id, "ai/" + key),
        }, method, input, control.signal);
      },
    };
  }

  private storage(): Runtime {
    return {
      async activate() {}, update() {}, async dispose() { return 0; },
      invoke: async (_alias, _method, input, control) => {
        const caller = control.caller && this.catalog.get(control.caller);
        if (!caller) throw fault("forbidden");
        const file = this.grantStore.location(identity(caller), (input as { key: string }).key);
        try { return (await stat(file)).isFile(); }
        catch (err) {
          if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
          throw err;
        }
      },
    };
  }

  /** For the trusted host's data import only. No storage path is exposed on IPC. */
  storageLocation(id: string, message: Message) {
    const provider = this.catalog.get(id);
    if (!provider || !this.owns(message)) throw fault("forbidden");
    const owner = identity(provider);
    return this.grantStore.location(owner, this.grantStore.resource(owner, message));
  }

  private serialize<T>(work: () => Promise<T>) {
    const result = this.queue.then(work);
    this.queue = result.then(() => {}, () => {});
    return result;
  }

  readonly pageAI = (pluginId: string, digest: string, targetId: string) => {
    const owner = this.catalog.get(pluginId);
    if (!owner || owner.pkg.digest !== digest) return;
    const entries: [string, string[]][] = Object.keys(owner.pkg.views[targetId]?.inject ?? {}).flatMap(needs => {
      const grant = this.pageGrant({ pluginId, targetId, needs });
      return grant && isAI(grant.to) ? [[needs, [...grant.methods]]] : [];
    });
    return entries.length ? Object.fromEntries(entries) : undefined;
  };

  async manageAI(input: PluginAIRequest, signal: AbortSignal = new AbortController().signal) {
    if (this.closed || this.closing) throw fault("unavailable");
    const path = join(this.dir, "installed.json");
    const key = "user::" + input.pluginId;
    const record = (await readInstalledPluginStore(path)).plugins[key];
    if (!record?.kernel) throw fault("forbidden");
    // Do not hold the install queue while waiting for a remote MCP method list.
    const { editor, next } = await this.ai.edit(input, record, this.options.account, signal);
    if (!next) return editor;
    return this.serialize(async () => {
      if (this.closed || this.closing) throw fault("unavailable");
      const updated = await updateInstalledPluginStore(path, store => {
        if (!isDeepStrictEqual(store.plugins[key], record)) throw fault("incompatible");
        store.plugins[key] = next;
      }, async () => signal.throwIfAborted());
      await this.reconcile(updated, input.pluginId);
      if (this.allowed()) await this.lifecycle.startup(input.pluginId);
      return editor;
    });
  }

  async restore() {
    for (const service of ["storage", "model", "assistant"] as const) {
      const id = BUILTIN_PLUGIN_IDS[service];
      const entry: Installed = {
        source: "platform", installation: "platform",
        pkg: {
          root: "", digest: "", views: {}, desktop: undefined,
          manifest: { id, name: service, version: "1", schemaVersion: 3, components: {} },
          service: { path: "", provides: { [service]: await platformContract(id + "@1") }, inject: {} },
        },
      };
      this.catalog.set(id, entry);
      this.kernel.register(entry.pkg);
    }
    await this.refresh();
  }

  refresh() {
    return this.serialize(() => this.reload());
  }

  private async reload(enabled = this.enabled) {
    if (!enabled || !this.globalEnabled()) {
      this.lifecycle.clear();
      // Drain only this catalog. Other host registrations have their own lifetime.
      await this.kernel.drain([...this.catalog.keys()]);
    }
    this.enabled = enabled;
    await this.reconcile(await readInstalledPluginStore(join(this.dir, "installed.json")));
    if (this.allowed()) await this.lifecycle.startup();
  }

  readonly publish: PublishPluginInstall = (previous, commit, target) => this.serialize(async () => {
    if (this.closed || this.closing) throw fault("unavailable");
    const { id, candidate, action } = target;
    const old = this.catalog.get(id);
    const sameSource = old && candidate?.source === old.source;
    const key = "user::" + id;
    const wasReady = this.kernel.status(id)?.ready;
    const prior = [...this.active.values()].filter(g => g.from === id || g.to === id);
    if (old && sameSource && candidate) {
      const preview = new Map(this.catalog);
      preview.set(id, { ...old, pkg: candidate.pkg });
      for (const grant of prior) {
        if (!isAI(grant.to) && !isDeepStrictEqual(checkBinding(preview, grant), grant)) throw fault("incompatible");
      }
    }
    const updated = await commit();
    const record = updated.plugins[key];
    if (!previous?.kernel && !record?.kernel) return updated;
    const reconcile = () => this.reconcile(updated, id);
    if (old && (action === "disable" || (sameSource && candidate?.pkg.digest !== old.pkg.digest))) {
      // Keep admission closed while verifying the installed snapshot and replacing its registrations.
      await this.kernel.drain(id, undefined, reconcile);
    } else await reconcile();

    // Published packages start lazily unless replacing a running instance of the same installation.
    if (old && previous && sameSource && wasReady && record?.enabled && old.pkg.digest !== record.behaviorDigest &&
        this.lifecycle.canStart(id)) {
      try {
        await this.kernel.start(id);
      } catch {
        const format = old.pkg.manifest.service?.dataVersion;
        const compatible = format !== undefined && format === candidate?.pkg.manifest.service?.dataVersion &&
          isDeepStrictEqual(previous.approvedPermissions, record.approvedPermissions) &&
          prior.every(grant => isDeepStrictEqual(this.active.get(keyOf(grant)), grant)) &&
          await verifyInstalledKernelPlugin(previous);
        const restored = await updateInstalledPluginStore(join(this.dir, "installed.json"), store => {
          if (!isDeepStrictEqual(store.plugins[key], record)) throw fault("unavailable");
          store.plugins[key] = compatible ? previous : { ...record, enabled: false };
        });
        await this.reconcile(restored, id);
        if (compatible) await this.kernel.start(id);
        throw fault("unavailable", compatible ? "更新失败，已恢复原有版本。" : "更新失败，无法确认旧版兼容，已停用。");
      }
    }
    return updated;
  });

  private async reconcile(store: InstalledPluginStoreV1, changed?: string) {
    const next = new Map<string, Installed>();
    if (this.allowed()) {
      for (const record of Object.values(store.plugins)) {
        if (!record.enabled || !record.kernel) continue;
        const current = this.catalog.get(record.id);
        const ai = activePolicy(record, this.options.account);
        if (changed && changed !== record.id && current && current.pkg.digest === record.behaviorDigest &&
            isDeepStrictEqual(current.approvedPermissions, record.approvedPermissions) && isDeepStrictEqual(current.ai, ai) &&
            current.source === record.kernel.source && current.installation === record.kernel.installation) {
          next.set(record.id, current);
          continue;
        }
        const pkg = await verifyInstalledKernelPlugin(record);
        if (!pkg) continue;
        if (!this.options.worker && !Object.keys(pkg.views).length) continue;
        next.set(record.id, {
          pkg: this.options.worker ? pkg : { ...pkg, service: undefined, points: undefined },
          approvedPermissions: record.approvedPermissions, ...record.kernel, ai,
        });
      }
    }
    for (const [id, current] of this.catalog) {
      if (current.source === "platform") continue;
      const replacement = next.get(id);
      if (replacement && identity(current) === identity(replacement) && current.pkg.digest === replacement.pkg.digest &&
          isDeepStrictEqual(current.approvedPermissions, replacement.approvedPermissions) &&
          isDeepStrictEqual(current.ai, replacement.ai)) continue;
      for (const [key, grant] of this.active) {
        if (grant.from === id || grant.to === id) await this.invalidate(key);
      }
      await this.kernel.stop(id);
      this.lifecycle.forget(id);
      if (current.pkg.service) this.kernel.unregister(id);
      this.catalog.delete(id);
    }
    for (const [id, entry] of next) {
      if (this.catalog.has(id)) continue;
      this.catalog.set(id, entry);
      if (entry.pkg.service) this.kernel.register(entry.pkg);
    }
    for (const [from, owner] of next) {
      const policy = owner.ai;
      if (!policy) continue;
      const bind = (inject: NonNullable<Installed["pkg"]["service"]>["inject"], view?: string) => {
        for (const [alias, dep] of Object.entries(inject)) {
          const service = aiService(dep.contract, policy);
          if (!service) continue;
          const request: Binding = { from, view, alias, to: BUILTIN_PLUGIN_IDS[service], service, methods: dep.requested, resource: "data" };
          if (!this.active.has(keyOf(request)))
            this.apply(checkBinding(this.catalog, request));
        }
      };
      if (policy.background && owner.pkg.service) bind(owner.pkg.service.inject);
      for (const [view, entry] of Object.entries(owner.pkg.views)) bind(entry.inject, view);
    }
    for (const grant of this.grantStore.approvals) {
      if (!this.permits(grant) || this.active.has(keyOf(grant))) continue;
      try {
        if (isDeepStrictEqual(checkBinding(this.catalog, grant), grant)) this.apply(grant);
      } catch { /* Missing, disabled or changed packages never inherit authorization. */ }
    }
    this.refreshExtensions();
    this.refreshActions();
  }

  private permits(binding: Binding) {
    if (isAI(binding.to)) return false; // Only installed AI settings may activate platform AI.
    return this.options.collaboration !== false || binding.from === binding.to || binding.to === BUILTIN_PLUGIN_IDS.storage;
  }

  private refreshExtensions() {
    if (this.options.collaboration === false) return;
    for (const [id, owner] of this.catalog) {
      if (owner.pkg.points) this.kernel.updateExtensions(id, collectExtensions(owner, this.catalog, [...this.active.values()]));
    }
  }

  private apply(grant: Approval) {
    if (!grant.view) this.kernel.grant(grant.from, grant.alias, grant.to, grant.service);
    this.active.set(keyOf(grant), grant);
    this.refreshExtensions();
    this.refreshActions();
  }

  approve(binding: Binding) {
    const request = structuredClone(binding);
    const pending = { key: keyOf(request) };
    this.queuedApprovals.add(pending);
    return this.serialize(async () => {
      if (!this.queuedApprovals.delete(pending) || !this.allowed() || !this.permits(request)) throw fault("forbidden");
      const grant = checkBinding(this.catalog, request);
      const { key } = pending;
      if (isDeepStrictEqual(this.active.get(key), grant)) return;
      this.grantStore.replace(key, grant);
      await this.invalidate(key);
      if (this.grantStore.approvals.includes(grant)) this.apply(grant);
    });
  }

  async revoke(from: string, alias: string, view?: string) {
    // Never wait for a draining or activating instance before invalidating its authority.
    if (this.closed) throw fault("unavailable");
    const key = keyOf({ from, alias, view });
    for (const pending of this.queuedApprovals) {
      if (pending.key === key) this.queuedApprovals.delete(pending);
    }
    const grant = this.active.get(key);
    if (grant && isAI(grant.to)) {
      const owner = this.catalog.get(from);
      await this.invalidate(key);
      return this.serialize(async () => {
        if (!owner?.ai || this.catalog.get(from) !== owner) throw fault("incompatible");
        const updated = await updateInstalledPluginStore(join(this.dir, "installed.json"), store => {
          const record = store.plugins["user::" + from];
          if (!record || !isDeepStrictEqual(activePolicy(record, this.options.account), owner.ai))
            throw fault("incompatible");
          store.plugins["user::" + from] = withoutAIService(record, grant.service);
        });
        await this.reconcile(updated, from);
      });
    }
    this.grantStore.replace(key);
    await this.invalidate(key);
  }

  private async invalidate(key: string) {
    const grant = this.active.get(key);
    if (!grant) return;
    this.active.delete(key);
    for (const client of this.clients.values()) if (client.grant === grant) client.close();
    this.refreshActions();
    if (!grant.view) await this.kernel.revoke(grant.from, grant.alias);
    this.refreshExtensions();
  }

  /** Only the authenticated Main connection can register a verified, already open document. */
  providePage(doc: DocumentService, invoke: InvokePage) {
    const owner = this.catalog.get(doc.pluginId);
    const offers = owner?.pkg.views[doc.targetId]?.provides;
    const key = documentKey(doc.window, doc.pluginId, doc.targetId, doc.alias);
    if (!doc.window || !this.options.pageBridge?.() || !this.allowed() || this.closing ||
        !owner || owner.pkg.digest !== doc.packageDigest || !offers || !Object.hasOwn(offers, doc.alias) ||
        this.documents.has(key)) throw fault("forbidden");
    const lifetime = new AbortController();
    const pageSignal: AbortSignal = lifetime.signal;
    const retire = () => {
      this.documents.delete(key);
      lifetime.abort();
    };
    this.documents.set(key, { owner, generation: randomUUID(), retire, invoke });
    this.refreshActions();
    return { signal: pageSignal, close: () => {
      if (pageSignal.aborted) return;
      retire();
      this.refreshActions();
    } };
  }

  windowActions(window: string) {
    if (!window) return this.extensions;
    const actions = createMessageActions(item => !!this.pageGrant(item, window), this.options.messageOrder);
    actions.refresh(this.catalog.values());
    return actions;
  }

  watchActions(window: string, notify: (items: MessageAction[]) => void) {
    const menu = this.windowActions(window);
    if (window) this.menus.add(menu);
    const off = menu.watch(messageActions, notify);
    return () => { off(); this.menus.delete(menu); };
  }

  private pageGrant(item: Pick<MessageAction, "pluginId" | "targetId" | "needs">, window = "") {
    const grant = this.active.get(keyOf({ from: item.pluginId, alias: item.needs, view: item.targetId }));
    if (!grant || !this.options.pageBridge?.() || !this.allowed() || this.closing || !this.lifecycle.canStart(grant.to)) return;
    if (grant.providerView) {
      const document = this.documents.get(documentKey(window, grant.to, grant.providerView, grant.service));
      return document && this.catalog.get(grant.to) === document.owner ? grant : undefined;
    }
    const service = this.catalog.get(grant.to)?.pkg.service;
    if (!service || Object.entries(service.inject).some(([alias, dep]) =>
      !dep.optional && !this.active.has(keyOf({ from: grant.to, alias })))) return;
    return grant;
  }

  private refreshActions() {
    for (const doc of this.documents.values()) {
      if (this.closing || !this.allowed() || !this.options.pageBridge?.() ||
          this.catalog.get(doc.owner.pkg.manifest.id) !== doc.owner) doc.retire();
    }
    for (const page of this.pages.values()) {
      const { from, view, alias } = page.grant;
      if (this.pageGrant({ pluginId: from, targetId: view!, needs: alias }, page.window) !== page.grant) page.close();
    }
    this.extensions.refresh(this.catalog.values());
    for (const menu of this.menus) menu.refresh(this.catalog.values());
  }

  /** Main binds the document, installation and alias. This handle never grants access to a message. */
  connectPageAI(doc: DocumentService) {
    const { pluginId, targetId, alias, window } = doc;
    const grant = this.pageGrant({ pluginId, targetId, needs: alias }, window);
    if (!window || !grant || !isAI(grant.to) || this.catalog.get(pluginId)?.pkg.digest !== doc.packageDigest)
      throw fault("forbidden");
    return this.attachPage(grant, window);
  }

  /** Each authenticated document gets one disposable client for just this selection. */
  activatePage(selection: Pick<MessageAction, "pluginId" | "targetId" | "id" | "packageDigest">, message: Message, window = "") {
    const item = this.windowActions(window).list(messageActions).find(action =>
      action.pluginId === selection.pluginId && action.targetId === selection.targetId &&
      action.id === selection.id && action.packageDigest === selection.packageDigest);
    const grant = item && this.pageGrant(item, window);
    if (!grant || grant.resource !== "visibleMessage" || !this.owns(message)) throw fault("forbidden");
    return this.attachPage(grant, window, message);
  }

  private attachPage(grant: Approval, window: string, message?: Message) {
    const id = randomUUID();
    const lifetime = new AbortController();
    const pageSignal: AbortSignal = lifetime.signal;
    const close = () => {
      if (!this.pages.delete(id)) return;
      if (timer) clearTimeout(timer);
      this.messages.delete(id);
      lifetime.abort();
      this.kernel.disconnect(id);
    };
    const doc = grant.providerView && this.documents.get(documentKey(window, grant.to, grant.providerView, grant.service));
    const temporary = doc ? {
      generation: doc.generation, offer: doc.owner.pkg.views[grant.providerView!]!.provides[grant.service]!, invoke: doc.invoke,
    } : undefined;
    const methods = this.kernel.connect(id, grant.to, grant.service, [...grant.methods], close, temporary);
    const timer = message && setTimeout(close, 60_000).unref();
    this.pages.set(id, { grant, window, close });
    if (message) this.messages.set(id, { grant, message: { ...message }, expires: Date.now() + 60_000 });
    return {
      message: id, alias: grant.alias, methods: [...grant.methods], signal: pageSignal, close,
      call: async (method: string, input: unknown, signal?: AbortSignal) => {
        if (!this.options.pageBridge?.() || pageSignal.aborted || !grant.methods.includes(method) || (message && !this.owns(message))) throw fault("forbidden");
        const value = await methods[method]!(input, { signal });
        if (!this.options.pageBridge?.() || pageSignal.aborted || (message && !this.owns(message))) throw fault("forbidden");
        return value;
      },
    };
  }

  /** Trusted service entry. Only the returned bound methods can be passed to a caller. */
  open(from: string, alias: string, entry: string) {
    const key = keyOf({ from, alias });
    const grant = this.active.get(key);
    const offers = this.catalog.get(from)?.pkg.service?.provides;
    if (this.closing || !this.allowed() || !grant || !offers || !Object.hasOwn(offers, entry))
      throw fault("forbidden");
    const id = randomUUID();
    const methods = this.kernel.connect(id, from, entry, Object.keys(offers[entry]!.methods));
    const subscriptions = new Set<() => void>();
    const refs = new Map<string, NodeJS.Timeout>();
    const observing = new Map<string, Set<() => void>>();
    const close = () => {
      this.clients.delete(id);
      this.kernel.disconnect(id);
      for (const cancel of subscriptions) cancel();
      for (const [ref, timeout] of refs) {
        clearTimeout(timeout);
        this.messages.delete(ref);
      }
      refs.clear();
    };
    this.clients.set(id, { grant, close });
    const message = (message: Message) => {
      if (!this.clients.has(id) || !this.allowed() || this.active.get(key) !== grant ||
          grant.resource !== "visibleMessage" || !this.owns(message)) throw fault("forbidden");
      const ref = randomUUID();
      refs.set(ref, setTimeout(() => {
        for (const cancel of observing.get(ref) ?? []) cancel();
        refs.delete(ref);
        this.messages.delete(ref);
      }, 60_000).unref());
      this.messages.set(ref, { grant, message: { ...message }, expires: Date.now() + 60_000 });
      return ref;
    };
    const subscribe = (method: string, input: unknown, notify: (frame: StateFrame) => void,
      onError?: (code: string) => void) => {
      if (!this.clients.has(id) || !this.allowed() || this.active.get(key) !== grant) throw fault("forbidden");
      const methodShape = this.catalog.get(grant.to)?.pkg.service?.provides[grant.service]?.methods[method];
      const resources = Object.entries(methodShape?.input ?? {}).filter(([, type]) => type === "visibleMessage")
        .map(([field]) => Object.getOwnPropertyDescriptor(input ?? {}, field)?.value as string);
      if (resources.some(ref => !refs.has(ref))) throw fault("forbidden");
      const watch = this.kernel.subscribe(from, alias, method, input, notify, code => {
        cancel();
        onError?.(code);
      });
      const cancel = () => {
        subscriptions.delete(cancel);
        for (const ref of resources) {
          const set = observing.get(ref);
          set?.delete(cancel);
          if (!set?.size) observing.delete(ref);
        }
        watch();
      };
      subscriptions.add(cancel);
      for (const ref of resources) {
        const set = observing.get(ref) ?? new Set();
        set.add(cancel);
        observing.set(ref, set);
      }
      return cancel;
    };
    return { methods, message, subscribe, close };
  }

  readonly installationState = (record: InstalledPluginRecord) => {
    const entry = this.catalog.get(record.id);
    if (!entry || !this.allowed() || this.closing || entry.installation !== record.kernel?.installation ||
        entry.pkg.digest !== record.behaviorDigest) return "unavailable";
    if (!entry.pkg.manifest.service) return this.options.pageBridge?.() ? "page" : "unavailable";
    if (!entry.pkg.service || !this.lifecycle.canStart(record.id)) return "unavailable";
    return this.kernel.status(record.id)?.ready ? "running" : "registered";
  };

  status(id: string) { return this.kernel.status(id); }
  stats() { return this.kernel.stats(); }

  diagnostics() { return this.lifecycle.diagnostics(); }
  retry(id: string) { return this.serialize(() => this.lifecycle.retry(id)).finally(() => this.refreshActions()); }
  setMode(id: string, mode: Mode) {
    return this.serialize(async () => this.lifecycle.setMode(id, mode));
  }

  setEnabled(enabled: boolean) {
    return this.serialize(async () => {
      if (this.enabled === enabled || this.closed) return;
      await this.reload(enabled);
    });
  }

  close() {
    this.closing = true;
    this.refreshActions();
    return this.serialize(async () => {
      if (this.closed) return;
      this.lifecycle.clear();
      await this.kernel.drain();
      this.closed = true;
      for (const client of this.clients.values()) client.close();
      await this.kernel.close();
    });
  }
}
