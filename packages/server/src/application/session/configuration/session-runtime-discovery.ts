import { createPluginCapabilityInventory, discoverVykorExtensions } from "@vykor/agent-runtime";
import type { Settings } from "@vykor/host-config";
import type { SessionRecord } from "@vykor/domain-contracts/sessions";
import type { StandaloneSkillCatalog } from "../../skills/standalone-skill-catalog.js";
import { resolveSessionModelContextLimits } from "../../context-usage/assemble-session-context-usage.js";
import { createDefaultModelService } from "../../default-services/models/model-service.js";

export interface SessionRuntimeDiscoveryOptions {
  settings?: Settings;
  getSettings?: () => Settings;
  getSettingsForCwd?: (cwd: string) => Promise<Settings>;
  projectSkillRoot?(session: SessionRecord): string | undefined;
  standaloneSkillCatalog?: StandaloneSkillCatalog;
}

/** Shared discovery callbacks for session runtime and application assembly. */
export function createSessionRuntimeDiscovery(options: SessionRuntimeDiscoveryOptions) {
  const resolveSettings = async (cwd: string) =>
    options.getSettingsForCwd
      ? await options.getSettingsForCwd(cwd)
      : (options.getSettings?.() ?? options.settings);
  const standaloneSkills = (session: SessionRecord) =>
    options.standaloneSkillCatalog?.get(session.cwd, options.projectSkillRoot?.(session));
  return {
    resolveSettings,
    resolveStandaloneSkills: (session: SessionRecord) =>
      options.standaloneSkillCatalog?.forRun(session.cwd, options.projectSkillRoot?.(session)),
    resolveModelLimits: (session: SessionRecord, settings: Settings) =>
      resolveSessionModelContextLimits({
        session,
        settings,
        listProviders: () => createDefaultModelService({ current: settings }).list(),
      }),
    resolveSkillsList: async (session: SessionRecord, settings: Settings) =>
      (await discoverVykorExtensions(session.cwd, settings, {
        projectSkillRoot: options.projectSkillRoot?.(session),
        standaloneSkills: standaloneSkills(session) ?? (options.standaloneSkillCatalog ? false : undefined),
      })).skillRegistry.modelVisibleList(),
    resolveSkillCatalog: async (session: SessionRecord) => {
      const settings = await resolveSettings(session.cwd);
      if (!settings) throw new Error("session_input_skill_catalog_unavailable");
      return (await discoverVykorExtensions(session.cwd, settings, {
        projectSkillRoot: options.projectSkillRoot?.(session), standaloneSkills: standaloneSkills(session),
      })).skillRegistry;
    },
    resolvePluginInventory: async (session: SessionRecord) => {
      const settings = await resolveSettings(session.cwd);
      // A host that cannot resolve settings simply has no plugin inventory; ordinary
      // chat must keep working, while explicit plugin references still fail in admit().
      if (!settings) return createPluginCapabilityInventory([]);
      return (await discoverVykorExtensions(session.cwd, settings, { standaloneSkills: false })).pluginCapabilityInventory;
    },
  };
}
