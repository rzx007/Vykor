import { fault, type KernelEvent, type PluginKernel } from "@vykor/plugins";
import { platformAIService } from "@vykor/plugin-contracts/manifest";
import { aiService } from "../plugin-ai/policy.js";
import { identity, type GrantStore, type Installed, type Mode } from "./grants.js";

export interface LifecycleOptions {
  idleMs?: number;
  retryMs?: number;
}

export class Lifecycle {
  private readonly idle = new Map<string, NodeJS.Timeout>();
  private readonly retries = new Map<string, NodeJS.Timeout>();
  private readonly failures = new Map<string, number>();
  private readonly events: KernelEvent[] = [];

  constructor(private readonly kernel: PluginKernel, private readonly catalog: Map<string, Installed>,
    private readonly grantStore: GrantStore, private readonly allowed: () => boolean, private readonly options: LifecycleOptions) {}

  record(event: KernelEvent) {
    this.events.push(event);
    if (this.events.length > 256) this.events.shift();
    if (event.phase === "activate" && event.error) {
      this.failures.set(event.plugin, (this.failures.get(event.plugin) ?? 0) + 1);
    } else if (event.phase === "dispatch" && !event.error) this.failures.delete(event.plugin);
  }

  diagnostics() { return structuredClone(this.events); }

  mode(id: string): Mode {
    const entry = this.catalog.get(id);
    const requested = entry?.pkg.service && entry.pkg.manifest.service;
    const approved = entry && this.grantStore.mode(identity(entry));
    return { startup: requested?.activation === "startup" && approved?.startup === true,
      keepAlive: !!requested?.keepAlive && approved?.keepAlive === true };
  }

  setMode(id: string, mode: Mode) {
    const entry = this.catalog.get(id);
    const requested = entry?.pkg.service && entry.pkg.manifest.service;
    if (!entry || !requested || !this.allowed() || (mode.startup && requested.activation !== "startup") ||
        (mode.keepAlive && !requested.keepAlive)) throw fault("forbidden");
    this.grantStore.setMode(identity(entry), mode);
    if (!mode.startup && !mode.keepAlive) this.cancelRetry(id);
    this.changed();
  }

  changed() {
    for (const id of this.catalog.keys()) {
      const state = this.kernel.status(id);
      if (!this.allowed() || !state || state.busy || this.mode(id).keepAlive) {
        clearTimeout(this.idle.get(id));
        this.idle.delete(id);
      } else if (!this.idle.has(id)) {
        this.idle.set(id, setTimeout(() => {
          this.idle.delete(id);
          const current = this.kernel.status(id);
          if (this.allowed() && current?.generation === state.generation && !current.busy && !this.mode(id).keepAlive)
            void this.kernel.drain(id).catch(() => {});
        }, this.options.idleMs ?? 60_000).unref());
      }
    }
  }

  canStart(id: string) {
    const entry = this.catalog.get(id);
    if ((this.failures.get(id) ?? 0) >= 3) return false;
    // A new package must wait for approval. Missing consent is not an activation failure.
    return !Object.values(entry?.pkg.service?.inject ?? {}).some(dep =>
      !dep.optional && platformAIService(dep.contract) && (!entry?.ai?.background || !aiService(dep.contract, entry.ai)));
  }

  async startup(target?: string) {
    for (const id of target ? [target] : this.catalog.keys()) {
      if (this.mode(id).startup && this.allowed()) await this.recover(id, "startup");
    }
  }

  crashed(id: string) {
    this.failures.set(id, (this.failures.get(id) ?? 0) + 1);
    if (this.mode(id).keepAlive) this.schedule(id, "keepAlive");
  }

  private schedule(id: string, reason: keyof Mode) {
    if (!this.allowed() || !this.canStart(id) || this.retries.has(id)) return;
    const timer = setTimeout(() => {
      this.retries.delete(id);
      void this.recover(id, reason);
    }, this.options.retryMs ?? 500);
    this.retries.set(id, timer.unref());
  }

  private async recover(id: string, reason: keyof Mode) {
    if (!this.mode(id)[reason] || !this.allowed() || !this.canStart(id)) return;
    try { await this.kernel.start(id); }
    catch { this.schedule(id, reason); }
  }

  private cancelRetry(id: string) {
    clearTimeout(this.retries.get(id));
    this.retries.delete(id);
  }

  forget(id: string) {
    this.cancelRetry(id);
    clearTimeout(this.idle.get(id));
    this.idle.delete(id);
    this.failures.delete(id);
  }

  async retry(id: string) {
    await this.kernel.waitForExit(id);
    if (!this.allowed() || !this.catalog.get(id)?.pkg.manifest.service) throw fault("forbidden");
    this.forget(id);
    return this.kernel.start(id);
  }

  clear() {
    for (const id of this.catalog.keys()) this.forget(id);
  }
}
