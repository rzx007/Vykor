import { createHash } from "node:crypto";
import { z } from "zod";
import { platformAIService } from "@vykor/plugin-contracts/manifest";
import type { InstalledPluginRecord } from "@vykor/plugins";

const name = z.string().min(1).max(200).refine(s => s === s.trim());
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const settings = z.object({
  modelEnabled: z.boolean(),
  assistantEnabled: z.boolean(),
  model: name.optional(),
  dailyTokens: z.number().int().positive().safe().optional(),
  background: z.boolean().optional(),
  profile: z.boolean().optional(),
  projects: z.array(z.object({
    projectId: name, facts: z.boolean().optional(), memory: z.boolean().optional(),
  }).strict()).optional(),
  skills: z.array(name).optional(),
  tools: z.array(z.literal("CurrentTime")).optional(),
  mcp: z.array(z.object({ server: name, methods: z.array(name).min(1) }).strict()).optional(),
}).strict();
const target = z.object({ pluginId: name }).strict();
export const aiRequest = z.union([
  target, target.extend({ revision: digest, settings }), target.extend({ revision: digest, discover: name }),
]);
const grant = z.object({ binding: digest, settings, endpoints: z.record(z.string(), digest) }).strict();
export type AIPolicy = z.infer<typeof settings> & Pick<z.infer<typeof grant>, "binding" | "endpoints">;

export const fingerprint = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function installationBinding(record: InstalledPluginRecord, account: string) {
  return fingerprint([account, record.id, record.kernel?.source, record.kernel?.installation, record.behaviorDigest]);
}

export function activePolicy(record: InstalledPluginRecord, account: string): AIPolicy | undefined {
  if (!record.kernel?.ai) return;
  const saved = grant.safeParse(record.kernel.ai);
  if (!saved.success || saved.data.binding !== installationBinding(record, account)) return;
  const { settings, endpoints, binding } = saved.data;
  const approved = (service: string) => record.approvedPermissions.some(p => p === "ai:" + service || p === "ai:" + service + "?");
  if ((settings.modelEnabled && !approved("model")) || (settings.assistantEnabled && !approved("assistant"))) return;
  return { ...settings, endpoints, binding };
}

export function aiService(contract: string, policy?: AIPolicy) {
  const service = platformAIService(contract);
  return service && policy?.[service === "model" ? "modelEnabled" : "assistantEnabled"] ? service : undefined;
}
