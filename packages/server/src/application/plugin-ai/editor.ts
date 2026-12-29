import type { Settings } from "@vykor/host-config";
import { platformAIService } from "@vykor/plugin-contracts/manifest";
import { fault, verifyInstalledKernelPlugin, type InstalledPluginRecord } from "@vykor/plugins";
import type { PluginAIEditor, PluginAIRequest, PluginAISettings } from "@vykor/plugin-contracts/desktop";
import { activePolicy, fingerprint, installationBinding } from "./policy.js";
import { assistantChoices, discoverMethods, mcpEndpoints } from "./resources.js";

export type AIChoices = {
  settings(): Settings | undefined;
  models?(settings: Settings): Promise<string[]>;
  projects?(): PluginAIEditor["projects"];
};

function validateSelection(selection: PluginAISettings, editor: PluginAIEditor) {
  const { model, assistant, background } = editor.capabilities;
  if ((selection.modelEnabled && !model) || (selection.assistantEnabled && !assistant) ||
      (selection.background && !background) || (selection.model && !editor.models.includes(selection.model)))
    throw fault("forbidden");
  if (!selection.assistantEnabled && (selection.profile || selection.projects?.length ||
      selection.skills?.length || selection.tools?.length || selection.mcp?.length)) throw fault("forbidden");
  if (selection.projects?.some(p => !editor.projects.some(item => item.projectId === p.projectId)) ||
      selection.skills?.some(name => !editor.skills.includes(name)) ||
      selection.tools?.some(name => !editor.tools.includes(name))) throw fault("forbidden");
}

// No server is contacted just to open the editor. Only explicit discovery or a grant can connect.
export async function editAI(input: PluginAIRequest, record: InstalledPluginRecord, account: string,
  choices: AIChoices, signal: AbortSignal) {
  const pkg = await verifyInstalledKernelPlugin(record);
  if (!pkg || !record.kernel || record.id !== input.pluginId || record.scope !== "user") throw fault("forbidden");
  const settings = choices.settings();
  if (!settings) throw fault("unavailable");
  const requests = [...Object.values(pkg.views), ...(pkg.service ? [pkg.service] : [])]
    .flatMap(entry => Object.values(entry.inject).map(dep => platformAIService(dep.contract)));
  const capabilities = {
    model: requests.includes("model"), assistant: requests.includes("assistant"),
    background: Object.values(pkg.service?.inject ?? {}).some(dep => platformAIService(dep.contract)),
  };
  if (!capabilities.model && !capabilities.assistant) throw fault("forbidden");
  const binding = installationBinding(record, account);
  const endpoints = capabilities.assistant ? mcpEndpoints(settings) : {};
  const revision = (item: InstalledPluginRecord) =>
    fingerprint([binding, item.updatedAt, item.kernel?.ai, item.approvedPermissions, settings.provider, endpoints]);
  if ("revision" in input && input.revision !== revision(record)) throw fault("incompatible");
  const previous = activePolicy(record, account);
  const saved = previous && record.kernel.ai?.settings;
  const current = saved ? { ...saved } : { modelEnabled: false, assistantEnabled: false };
  if (current.mcp) current.mcp = current.mcp.filter(m => previous?.endpoints[m.server] === endpoints[m.server] && endpoints[m.server]);
  const editor: PluginAIEditor = {
    version: pkg.manifest.version, capabilities, revision: revision(record), settings: current,
    models: [...new Set([settings.model, ...(await choices.models?.(settings) ?? [])].filter(Boolean))],
    projects: capabilities.assistant ? choices.projects?.() ?? [] : [],
    ...(capabilities.assistant ? await assistantChoices(settings) : { skills: [], tools: [] }),
    mcp: Object.keys(endpoints).map(server => ({
      server, methods: current.mcp?.find(m => m.server === server)?.methods ?? [],
    })),
  };
  signal.throwIfAborted();
  if ("discover" in input) {
    const server = editor.mcp.find(m => m.server === input.discover);
    if (!server) throw fault("forbidden");
    server.methods = await discoverMethods(settings, input.discover, endpoints[input.discover], signal);
  }
  if (!("settings" in input)) return { editor };
  const selected = input.settings;
  const enabled = selected.modelEnabled || selected.assistantEnabled;
  if (enabled) validateSelection(selected, editor);
  const grants = enabled ? selected.mcp ?? [] : [];
  if (new Set(grants.map(item => item.server)).size !== grants.length) throw fault("forbidden");
  for (const { server, methods } of grants) {
    const target = editor.mcp.find(m => m.server === server);
    if (!target) throw fault("forbidden");
    target.methods = await discoverMethods(settings, server, endpoints[server], signal);
    if (methods.some(method => !target.methods.includes(method))) throw fault("forbidden");
  }
  const next = withAISettings(record, enabled ? { binding, settings: selected,
    endpoints: Object.fromEntries(grants.map(({ server }) => [server, endpoints[server]!])) } : undefined);
  editor.revision = revision(next);
  editor.settings = next.kernel?.ai?.settings ?? { modelEnabled: false, assistantEnabled: false };
  return { editor, next };
}

type Grant = NonNullable<InstalledPluginRecord["kernel"]>["ai"];
function withAISettings(record: InstalledPluginRecord, grant: Grant): InstalledPluginRecord {
  const kernel = { ...record.kernel! };
  if (grant) kernel.ai = grant;
  else delete kernel.ai;
  const approvedPermissions = record.requestedPermissions.filter(permission => {
    if (permission === "ai:model?") return grant?.settings.modelEnabled;
    if (permission === "ai:assistant?") return grant?.settings.assistantEnabled;
    return record.approvedPermissions.includes(permission);
  });
  return { ...record, kernel, approvedPermissions, updatedAt: new Date().toISOString() };
}

// A trusted host can withdraw a service without rediscovering remaining resources.
export function withoutAIService(record: InstalledPluginRecord, service: string) {
  const grant = record.kernel?.ai;
  if (!grant) throw fault("forbidden");
  const { modelEnabled, assistantEnabled, background, model, dailyTokens } = grant.settings;
  if (service === "model" && assistantEnabled)
    return withAISettings(record, { ...grant, settings: { ...grant.settings, modelEnabled: false } });
  if (service === "assistant" && modelEnabled)
    return withAISettings(record, { binding: grant.binding, endpoints: {},
      settings: { modelEnabled, assistantEnabled: false, ...(background && { background }),
        ...(model && { model }), ...(dailyTokens && { dailyTokens }) } });
  return withAISettings(record, undefined);
}
