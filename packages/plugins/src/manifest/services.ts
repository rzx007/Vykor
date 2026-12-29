import { parseDeclaration, serviceAlias as alias } from "./schema.js";
import { createHash } from "node:crypto";
import type { ValidatedNativePlugin } from "../shared/types.js";
import { z } from "zod";
import { PLUGIN_APP_MANIFEST_LIMITS, PLUGIN_APP_RESOURCE_LIMITS } from "@vykor/plugin-contracts/limits";
import type { PluginEntry, ServiceDeclaration, ServiceMethod } from "@vykor/plugin-contracts/manifest";
import { readPluginFileBytes } from "../components/safe-files.js";
import { assertRegularPluginCacheSnapshot, computePluginBehaviorDigest } from "../installation/cache.js";
import { buildAgentDefinition, parseAgentFrontmatter } from "@vykor/coordinator/definitions";
import type { AgentDefinition } from "@vykor/coordinator/definitions";
import { PLATFORM_SERVICE_CONTRACTS, type PlatformServiceContract } from "@vykor/plugin-contracts/manifest";

const scalar = z.enum(["string", "boolean"]);
const schema = z.object({
  methods: z.record(alias, z.object({
    input: z.record(alias, z.union([scalar, z.literal("visibleMessage")])),
    output: z.union([scalar, z.record(alias, scalar)]),
  }).strict()).refine(methods => Object.keys(methods).length > 0),
}).strict();

export interface ResolvedContract {
  contract: string;
  fingerprint: string;
  methods: Record<string, ServiceMethod>;
}

export interface Dependency extends ResolvedContract {
  requested: string[];
  optional: boolean;
}

export interface ResolvedEntry {
  provides: Record<string, ResolvedContract>;
  inject: Record<string, Dependency>;
}

export interface VerifiedAssistant {
  description?: string;
  systemPrompt?: string;
}

export function assertCompatible(need: Dependency, offer: ResolvedContract) {
  if (need.contract !== offer.contract || need.fingerprint !== offer.fingerprint ||
      need.requested.some(name => !Object.hasOwn(offer.methods, name))) {
    throw Object.assign(new Error("incompatible"), { code: "incompatible" });
  }
}

export async function platformContract(contract: string) {
  if (!Object.hasOwn(PLATFORM_SERVICE_CONTRACTS, contract)) throw new Error("Unknown platform contract");
  return resolveContract("", { contract: contract as PlatformServiceContract });
}

async function resolveContract(root: string, spec: ServiceDeclaration): Promise<ResolvedContract> {
  let raw: unknown;
  if (spec.contract.startsWith("vykor.")) {
    if (spec.schema || !Object.hasOwn(PLATFORM_SERVICE_CONTRACTS, spec.contract)) throw new Error("Unknown platform contract");
    raw = { methods: PLATFORM_SERVICE_CONTRACTS[spec.contract as PlatformServiceContract] };
  } else {
    if (!spec.schema) throw new Error("Missing contract schema");
    const file = await readPluginFileBytes(root, spec.schema, PLUGIN_APP_MANIFEST_LIMITS.manifestBytes);
    raw = parseDeclaration(file.bytes.toString("utf8"));
  }
  const { methods } = schema.parse(raw);
  const canonical = JSON.stringify(methods, (_, value) => typeof value === "object"
    ? Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]])) : value);
  return { contract: spec.contract, methods, fingerprint: createHash("sha256").update(canonical).digest("hex") };
}

async function resolveEntry(root: string, declaration: PluginEntry): Promise<ResolvedEntry> {
  const result: ResolvedEntry = { inject: {}, provides: {} };
  for (const [name, spec] of Object.entries(declaration.provides ?? {})) {
    if (spec.contract.startsWith("vykor.")) throw new Error("Local packages cannot provide platform services");
    result.provides[name] = await resolveContract(root, spec);
  }
  for (const [name, spec] of Object.entries(declaration.inject ?? {})) {
    const contract = await resolveContract(root, spec);
    if (spec.methods.some(method => !Object.hasOwn(contract.methods, method))) throw new Error("Unknown method");
    result.inject[name] = { ...contract, requested: spec.methods, optional: spec.optional ?? false };
  }
  return result;
}

export type VerifiedPackage = Awaited<ReturnType<typeof verifyServices>>;

async function readAssistant(root: string): Promise<VerifiedAssistant | undefined> {
  let bytes: Buffer;
  try {
    ({ bytes } = await readPluginFileBytes(root, "./assistant.md", PLUGIN_APP_MANIFEST_LIMITS.manifestBytes));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const { frontmatter, body } = parseAgentFrontmatter(bytes.toString("utf8"));
  const definition: AgentDefinition = buildAgentDefinition(frontmatter, body, {
    stem: "assistant",
    baseDir: root,
    source: "plugin",
    descriptionFallback: "Plugin assistant",
  });
  return {
    ...(definition.description ? { description: definition.description } : {}),
    ...(definition.systemPrompt ? { systemPrompt: definition.systemPrompt } : {}),
  };
}

export async function verifyServices({root, manifest, desktop}: ValidatedNativePlugin) {
  await assertRegularPluginCacheSnapshot(root);
  const digest = await computePluginBehaviorDigest(root);
  const assistant = await readAssistant(root);
  const service = manifest.service && {
    ...await resolveEntry(root, manifest.service),
    path: (await readPluginFileBytes(root, manifest.service.entry, PLUGIN_APP_RESOURCE_LIMITS.resourceBytes)).path,
  };
  if (desktop?.diagnostics.length) throw new Error("Invalid desktop declaration");
  const views: Record<string, ResolvedEntry> = {};
  for (const [id, view] of Object.entries(manifest.views ?? {})) {
    if (!view.provides && !view.inject) continue;
    const matches = desktop?.contributions.filter(c => c.id === id);
    if (matches?.length !== 1 || !matches[0]?.html || matches[0].mcpApp) throw new Error("Expected one local page");
    views[id] = await resolveEntry(root, view);
  }
  const points: Record<string, ResolvedContract> = {};
  for (const [name, spec] of Object.entries(manifest.extensionPoints ?? {})) {
    if (!service) throw new Error("An extension point requires a backend");
    points[name] = await resolveContract(root, spec.service);
  }
  for (const [name, items] of Object.entries(manifest.contributes ?? {})) {
    const seen = new Set<string>();
    for (const item of items) {
      if ("targetId" in item) {
        const need = views[item.targetId]?.inject[item.needs];
        if (name !== "vykor.message.actions@1" || !need?.requested.some(method =>
          Object.values(need.methods[method]!.input).includes("visibleMessage")))
          throw new Error("Invalid desktop action");
      } else if (name.startsWith("vykor.") || !service?.provides[item.service]) {
        throw new Error("Invalid contribution");
      }
      const key = ("targetId" in item ? item.targetId : item.owner) + "/" + item.id;
      if (seen.has(key)) throw new Error("Duplicate contribution");
      seen.add(key);
    }
  }
  return { root, digest, manifest, service, desktop, views, ...(assistant ? { assistant } : {}), ...(manifest.extensionPoints ? { points } : {}) };
}
