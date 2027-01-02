import { createHash, createHmac, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BUILTIN_PLUGIN_IDS } from "@vykor/plugin-contracts/manifest";
import { desktopSlotMethods } from "@vykor/plugin-contracts/desktop";
import { assertCompatible, fault, type VerifiedPackage } from "@vykor/plugins";
import { aiService, type AIPolicy } from "../plugin-ai/policy.js";

export interface Installed {
  pkg: VerifiedPackage;
  source: string;
  installation: string;
  ai?: AIPolicy;
  approvedPermissions?: readonly string[];
}

export interface Binding {
  view?: string;
  providerView?: string;
  from: string;
  alias: string;
  to: string;
  service: string;
  methods: readonly string[];
  resource: "ownStorage" | "visibleMessage" | "data";
}

export interface Approval extends Binding {
  caller: string;
  provider: string;
  contract: string;
  fingerprint: string;
}

export const isAI = (id: string) => id === BUILTIN_PLUGIN_IDS.model || id === BUILTIN_PLUGIN_IDS.assistant;
export const identity = (entry: Installed) => JSON.stringify([entry.pkg.manifest.id, entry.source, entry.installation]);
export const keyOf = (grant: Pick<Binding, "from" | "view" | "alias">) =>
  grant.view === undefined ? grant.from + "/" + grant.alias : [grant.from, grant.view, grant.alias].join("/");

export function checkBinding(catalog: Map<string, Installed>, request: Binding): Approval {
  const { from, alias, to, service, methods, resource } = request;
  const caller = catalog.get(from), provider = catalog.get(to);
  if (!caller || !provider) throw fault("unavailable");
  const { view, providerView } = request;
  // A backend cannot depend on the availability of any particular document.
  if (providerView !== undefined && !view) throw fault("forbidden");
  const inject = view === undefined ? caller.pkg.service?.inject : caller.pkg.views[view]?.inject;
  const provides = providerView === undefined ? provider.pkg.service?.provides : provider.pkg.views[providerView]?.provides;
  if (!inject || !provides) throw fault("forbidden");
  const ai = isAI(to);
  if (ai && (providerView || resource !== "data" || !Object.hasOwn(inject, alias) ||
    aiService(inject[alias]!.contract, caller.ai) !== service ||
    (view !== undefined && !caller.approvedPermissions?.includes("desktop:render")))) throw fault("forbidden");
  if (view !== undefined && !ai) {
    const page = caller.pkg.desktop?.contributions.find(item => item.id === view);
    if (!page || resource !== "visibleMessage" ||
        !desktopSlotMethods({ ...page, pluginId: from, scope: "user", version: caller.pkg.manifest.version,
          packageDigest: caller.pkg.digest,
          approvedCapabilities: page.requiredCapabilities.filter(cap => caller.approvedPermissions?.includes(cap)),
        }, true).has("session.readMessages"))
      throw fault("forbidden");
  }
  if (!Object.hasOwn(inject, alias) || !Object.hasOwn(provides, service)) throw fault("forbidden");
  const need = inject[alias]!, offer = provides[service]!;
  assertCompatible(need, offer);
  if (!Array.isArray(methods) || methods.length !== need.requested.length ||
      !need.requested.every(m => methods.includes(m))) throw fault("forbidden");
  const scope = need.contract === "vykor.storage@1" ? "ownStorage"
    : methods.some(m => Object.values(need.methods[m]!.input).includes("visibleMessage")) ? "visibleMessage" : "data";
  if (resource !== scope) throw fault("forbidden");
  return { from, ...(view === undefined ? {} : { view }), ...(providerView === undefined ? {} : { providerView }),
    alias, to, service, methods: [...methods].sort(), resource,
    caller: identity(caller), provider: identity(provider), contract: need.contract, fingerprint: need.fingerprint };
}

export interface Message { sessionId: string; messageId: string }

export interface Mode {
  startup: boolean;
  keepAlive: boolean;
}

interface State {
  modes?: Record<string, Mode>;
  secret: string;
  grants: Approval[];
}

function hash(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

/** One daemon owns writes. Accounts have separate decisions and independent opaque message keys. */
export class GrantStore {
  private readonly path: string;
  private state: State;
  private persisted: boolean;

  constructor(private readonly dir: string, account: string) {
    this.path = join(dir, hash(account) + ".json");
    this.persisted = existsSync(this.path);
    if (this.persisted) {
      this.state = JSON.parse(readFileSync(this.path, "utf8"));
      if (!this.state.secret || !Array.isArray(this.state.grants)) throw fault("invalid");
    } else {
      this.state = { secret: randomUUID(), grants: [] };
    }
  }

  get approvals() { return this.state.grants; }

  replace(key: string, grant?: Approval) {
    const grants = this.approvals.filter(item => keyOf(item) !== key);
    if (grant) grants.push(grant);
    this.save({ ...this.state, grants });
  }

  mode(owner: string) {
    return this.state.modes?.[owner];
  }

  setMode(owner: string, mode: Mode) {
    this.save({ ...this.state, modes: { ...this.state.modes, [owner]: { ...mode } } });
  }

  private save(next: State) {
    mkdirSync(this.dir, { recursive: true });
    const temp = this.path + "." + randomUUID();
    try {
      writeFileSync(temp, JSON.stringify(next), { flag: "wx", mode: 0o600 });
      renameSync(temp, this.path);
      this.state = next;
      this.persisted = true;
    } finally {
      rmSync(temp, { force: true });
    }
  }

  // Migration validation opens the catalog read-only. Persist the account key before
  // exposing the first identifier or path so it stays stable across restarts.
  private get secret() {
    if (!this.persisted) this.save(this.state);
    return this.state.secret;
  }

  resource(provider: string, message: Message) {
    return createHmac("sha256", this.secret)
      .update(JSON.stringify([provider, message.sessionId, message.messageId])).digest("hex");
  }

  location(provider: string, key: string) {
    const area = createHmac("sha256", this.secret).update(provider).digest("hex");
    return join(this.dir, "data", area, hash(key));
  }
}
