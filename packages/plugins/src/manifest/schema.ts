import { z } from "zod";
import { isPluginIconSource } from "@vykor/plugin-contracts/presentation";
import { DESKTOP_CAPABILITIES, DESKTOP_ID, DESKTOP_PLACEMENTS } from "@vykor/plugin-contracts/desktop";
import { BUILTIN_PLUGIN_IDS, PLATFORM_SERVICE_CONTRACTS, type PlatformServiceContract } from "@vykor/plugin-contracts/manifest";

export function parseDeclaration(text: string): unknown {
  return JSON.parse(text, (key, value) => {
    if (key === "__proto__") throw new Error("Invalid field");
    return value;
  });
}

const declaredPathSchema = z
  .string()
  .min(3)
  .refine((value) => value.startsWith("./"), "component path must start with ./");

const toolComponentSchema = z
  .object({
    entry: declaredPathSchema,
    runtime: z.enum(["node", "wasm"]).optional(),
    permissions: z.array(z.string().min(1)).optional(),
  })
  .strict();

const pathListSchema = z.array(declaredPathSchema).min(1);

const componentsSchema = z
  .object({
    skills: pathListSchema.optional(),
    agents: pathListSchema.optional(),
    hooks: pathListSchema.optional(),
    mcpServers: pathListSchema.optional(),
    lspServers: pathListSchema.optional(),
    tools: z.array(z.union([declaredPathSchema, toolComponentSchema])).min(1).optional(),
    workflows: pathListSchema.optional(),
    channels: pathListSchema.optional(),
    providers: pathListSchema.optional(),
    outputStyles: pathListSchema.optional(),
    themes: pathListSchema.optional(),
    monitors: pathListSchema.optional(),
    binaries: pathListSchema.optional(),
  })
  .strict();

export const componentKinds = componentsSchema.keyof().options;

const permissionListSchema = z.array(z.string().min(1));

export const pluginId = z.string().regex(
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/,
  "id must be a stable dotted identifier with at least two segments",
);
export const serviceAlias = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]*$/).refine(key => !(key in Object.prototype) && key !== "then");
const slotId = z.string().regex(DESKTOP_ID).refine(key => !(key in Object.prototype));
const path = z.string().regex(/^\.\/[^\\:\0]+$/).refine(p =>
  p.slice(2).split("/").every(part => part && part !== "." && part !== ".."));
const unique = (values: string[]) => new Set(values).size === values.length;
const contractName = z.string().regex(/^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+@[1-9]\d*$/);
const declaration = z.object({
  contract: contractName,
  schema: path.optional(),
}).strict();
const platformDependency = z.string().transform((value, context) => {
  const optional = value.endsWith("?");
  const contract = optional ? value.slice(0, -1) : value;
  if (!Object.hasOwn(PLATFORM_SERVICE_CONTRACTS, contract)) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "Unknown platform service" });
    return z.NEVER;
  }
  const methods = Object.keys(PLATFORM_SERVICE_CONTRACTS[contract as PlatformServiceContract]);
  return { contract, methods, ...(optional ? { optional: true } : {}) };
});
const dependency = z.union([
  platformDependency,
  declaration.extend({
    methods: z.array(serviceAlias).nonempty().refine(unique),
    optional: z.boolean().optional(),
  }).strict().refine(spec => !spec.contract.startsWith("vykor."),
    "Built-in platform dependencies must use the service shorthand"),
]);
const entry = z.object({
  provides: z.record(serviceAlias, declaration).optional(),
  inject: z.record(serviceAlias, dependency).optional(),
}).strict();
const action = z.object({ id: slotId, title: z.string().trim().min(1), targetId: slotId, needs: serviceAlias }).strict();
const point = z.object({
  fields: z.record(serviceAlias, z.enum(["string", "boolean"])),
  uniqueBy: serviceAlias,
  service: declaration,
}).strict().refine(spec => spec.fields[spec.uniqueBy] === "string");
const contribution = z.object({
  owner: pluginId, id: slotId, service: serviceAlias,
  data: z.record(serviceAlias, z.union([z.string().min(1), z.boolean()])),
}).strict();

const view = entry.extend({
  slot: z.enum(DESKTOP_PLACEMENTS),
  title: z.string().trim().min(1).max(160).optional(),
  entry: declaredPathSchema.optional(),
  permissions: z.array(z.enum(DESKTOP_CAPABILITIES)).min(1)
    .refine(values => unique(values) && !values.includes("render")).optional(),
}).passthrough().refine(view =>
  !["id", "html", "url", "capabilities", "bridgeVersion", "pageServices"].some(key => Object.hasOwn(view, key)),
  "Invalid view fields. Use a named view with slot, entry and permissions.");

const reservedPluginIds = new Set<string>(Object.values(BUILTIN_PLUGIN_IDS));

export const pluginManifestSchema = z
  .object({
    $schema: z.string().url().optional(),
    schemaVersion: z.literal(3),
    id: pluginId,
    name: z.string().trim().min(1).max(160),
    version: z.string().min(1),
    description: z.string().optional(),
    icon: z.string().max(1_048_576).refine(value => value.startsWith("./") || isPluginIconSource(value), "Invalid plugin icon").optional(),
    introduction: z.string().max(65_536).optional(),
    prompts: z.array(z.object({
      title: z.string().trim().min(1).max(100),
      prompt: z.string().trim().min(1).max(16_384),
    }).strict()).max(16).optional(),
    author: z
      .object({
        name: z.string().min(1),
        email: z.string().email().optional(),
        url: z.string().url().optional(),
      })
      .strict()
      .optional(),
    homepage: z.string().url().optional(),
    repository: z.string().min(1).optional(),
    license: z.string().min(1).optional(),
    keywords: z.array(z.string().min(1)).optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
    components: componentsSchema.default({}),
    views: z.record(slotId, view).refine(views => Object.keys(views).length > 0 && Object.keys(views).length <= 256).optional(),
    settings: z.array(z.unknown()).max(32).optional(),
    service: entry.extend({
      entry: path, activation: z.enum(["lazy", "startup"]).optional(), keepAlive: z.boolean().optional(),
      dataVersion: z.number().int().positive().safe().optional(),
    }).optional(),
    extensionPoints: z.record(contractName.refine(name => !name.startsWith("vykor.")), point).optional(),
    contributes: z.record(contractName, z.array(z.union([action, contribution])).min(1)).optional(),
    permissions: z
      .object({
        /** Approval for reviewed app tools to write their own data. Not an OS sandbox. */
        pluginData: z.array(z.literal("write")).min(1).max(1).optional(),
        filesystem: permissionListSchema.optional(),
        network: permissionListSchema.optional(),
        process: permissionListSchema.optional(),
        secrets: permissionListSchema.optional(),
      })
      .strict()
      .optional(),
    runtime: z
      .object({
        engine: z.enum(["node", "wasm"]),
        isolation: z.enum(["worker", "process"]),
      })
      .strict()
      .optional(),
  })
  .strict()
  .refine(m => m.views || m.service || Object.keys(m.components).length > 0, "Missing plugin entry")
  .refine(m => !m.settings || m.views, "Settings require a view")
  .refine(m => !reservedPluginIds.has(m.id), "Reserved built-in plugin ID");

export type VykorPluginManifest = z.input<typeof pluginManifestSchema>;
export type PluginManifest = z.output<typeof pluginManifestSchema>;
