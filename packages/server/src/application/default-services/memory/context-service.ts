import { access } from "node:fs/promises";

import {
  assembleContextUsageSnapshot,
  createTip,
  formatContextUsageReport,
  type ContextUsageSnapshot,
} from "@vykor/core/context-budget";
import { getCredentialsFilePath, getConfigDir, normalizeApprovalMode, type Settings } from "@vykor/host-config";
import {
  buildPromptLayers,
  buildPromptLedgerSegments,
  discoverClaudeMdFiles,
  inspectPersonalPromptFiles,
  listPendingUserProfileUpdates,
  renderPromptLayers,
  type PersonalPromptFileDiagnostic,
  type PromptLayers,
} from "@vykor/prompts";
import { getLocalRulesDir, loadFacts } from "@vykor/personalization";
import { detectCredentialValue } from "@vykor/memory";
import { loadOutputStyles } from "@vykor/output-styles";
import { discoverVykorExtensions, withSharedExtensionDiscovery, type PluginCapabilityInventory } from "@vykor/agent-runtime";
import type { PluginCatalogEntry } from "@vykor/domain-contracts/inputs";

import { mergeCommandCatalog } from "../../../commands/commands.js";
import { listSkillCommands } from "../../../commands/default-command-catalog.js";
import type { ContextService, ModelProviderInfo } from "../../settings-api.js";
import {
  ContextUsageCache,
  sharedContextUsageCache,
} from "../../context-usage/context-usage-cache.js";
import { getBoundContextUsageLiveAssembler } from "../../context-usage/context-usage-live-binder.js";
import { resolveModelContextLimits, type ModelContextLimits } from "../../context-usage/assemble-session-context-usage.js";
import { createDefaultModelService } from "../models/model-service.js";
import { openMemoryManager } from "./memory-service.js";
import { readCurrentSettings, type DaemonSettingsRef } from "../shared.js";
import { formatPersonalPromptDiagnostics } from "../configuration/profile-service.js";

interface ContextStatusRow {
  source: string;
  status: string;
  written: string;
  injected: string;
  purpose: string;
}

function listPluginCatalogEntries(inventory: PluginCapabilityInventory): PluginCatalogEntry[] {
  return Array.from(inventory.plugins.values(), (plugin) => ({
    pluginId: plugin.pluginId,
    ...(plugin.icon ? { icon: plugin.icon } : {}),
    displayName: plugin.displayName,
    version: plugin.version,
    scope: plugin.scope,
    origin: plugin.origin,
    description: plugin.description,
    capabilities: [
      ...(plugin.skillNames.length ? ["skills" as const] : []),
      ...(plugin.mcpServerIds.length || plugin.nativeToolEntries.length ? ["tools" as const] : []),
      ...(plugin.agentNames.length ? ["agents" as const] : []),
    ],
  }));
}

export function createDefaultContextService(
  ref: DaemonSettingsRef,
  cache: ContextUsageCache = sharedContextUsageCache,
  options: {
    assembleLive?: (input: {
      sessionId: string;
      cwd: string;
      previousContextWindow?: number;
    }) => Promise<ContextUsageSnapshot | null>;
    getSettingsForCwd?: (cwd: string) => Promise<Settings>;
    listProviders?: () => Promise<ModelProviderInfo[]> | ModelProviderInfo[];
    resolveModelLimits?: (input: {
      model: string;
      providerHint?: string;
    }) => Promise<ModelContextLimits> | ModelContextLimits;
  } = {},
): ContextService {
  const getSettingsForCwd = options.getSettingsForCwd ?? (() => readCurrentSettings(ref));
  const service: ContextService = {
    async composerCatalog({ cwd, sessionId, projectSkillRoot, standaloneSkills }) {
      const loadCatalog = async () => {
        const settings = await getSettingsForCwd(cwd);
        const { pluginCapabilityInventory, skillRegistry } = await discoverVykorExtensions(cwd, settings, { projectSkillRoot, standaloneSkills });
        return {
          ...(!sessionId && { approvalMode: normalizeApprovalMode(settings.permission?.mode) ?? "ask" }),
          commands: mergeCommandCatalog(listSkillCommands(skillRegistry)),
          plugins: listPluginCatalogEntries(pluginCapabilityInventory),
        };
      };
      if (!sessionId) return loadCatalog();

      return withSharedExtensionDiscovery(async () => {
        const catalog = await loadCatalog();
        const usage = await service.usage({ cwd, sessionId }).catch(() => null);
        return { ...catalog, contextUsage: usage?.snapshot ?? null };
      });
    },
    async plugins({ cwd }) {
      const settings = await getSettingsForCwd(cwd);
      const { pluginCapabilityInventory } = await discoverVykorExtensions(cwd, settings, { standaloneSkills: false });
      return { plugins: listPluginCatalogEntries(pluginCapabilityInventory) };
    },
    async preview({ cwd }) {
      const settings = await readCurrentSettings(ref);
      const { manager } = await openMemoryManager(cwd);
      const memoryContent =
        settings.memory?.enabled !== false
          ? manager.buildMemoryPrompt(settings.memory?.maxFiles ?? 10)
          : undefined;
      const { skillRegistry } = await discoverVykorExtensions(cwd, settings);
      const layers = await buildPromptLayers({
        cwd,
        permissionMode: settings.permission.mode,
        fastMode: settings.fastMode,
        effort: settings.effort,
        passes: settings.passes,
        memoryContent,
        skillsList: skillRegistry.modelVisibleList(),
      });
      const diagnostics = await inspectPersonalPromptFiles();
      return { report: formatPromptLayersReport(layers, 2_000, diagnostics) };
    },
    async status({ cwd }) {
      const settings = await readCurrentSettings(ref);
      const diagnostics = await inspectPersonalPromptFiles();
      const pendingUserUpdates = await listPendingUserProfileUpdates();
      const projectInstructionFiles = await discoverClaudeMdFiles(cwd);
      const { manager, directory: memoryDirectory } = await openMemoryManager(cwd);
      const memoryEntries = await manager.getAll();
      const { skillRegistry } = await discoverVykorExtensions(cwd, settings);
      let factCount = 0;
      let factsUnreadable = false;
      try {
        factCount = loadFacts(cwd).facts.filter((fact) =>
          fact.status !== "superseded" && !detectCredentialValue(fact.value)).length;
      } catch {
        factsUnreadable = true;
      }
      const credentialsPath = getCredentialsFilePath();
      const credentialsConfigured = await pathExists(credentialsPath);
      const outputStyles = loadOutputStyles();

      const rows: ContextStatusRow[] = [
        {
          source: diagnostics[0]?.file === "SOUL.md" ? "SOUL.md (legacy)" : "AGENTS.md (global)",
          status: diagnosticStatus(diagnostics[0]),
          written: "Settings → Global Instructions or /profile init",
          injected: "system prompt context Global Instructions",
          purpose: "cross-project identity and workflow defaults",
        },
        {
          source: "USER.md",
          status: diagnosticStatus(diagnostics.find(item => item.file === "USER.md")),
          written: "Settings → Memory, Remember, or EditPersonalMemory",
          injected: "system prompt volatile Personal Memory",
          purpose: "user long-term preferences",
        },
        {
          source: "USER pending",
          status: `${pendingUserUpdates.length} pending`,
          written: "queueUserProfileUpdate()",
          injected: "not injected until approved",
          purpose: "review boundary for USER.md changes",
        },
        {
          source: "local_rules",
          status: factsUnreadable ? "unreadable" : `${factCount} sourced`,
          written: "session extraction, /facts replace",
          injected: "system prompt volatile local rules",
          purpose: "machine environment facts",
        },
        {
          source: "Project Instructions",
          status: `${projectInstructionFiles.length} file(s)`,
          written: "manual project files",
          injected: "system prompt context Project Instructions",
          purpose: "repo rules and workflows",
        },
        {
          source: "settings.systemPrompt",
          status: settings.systemPrompt?.trim() ? "set" : "empty",
          written: "legacy settings",
          injected: "available for migration in Global Instructions",
          purpose: "previous workbench instructions",
        },
        {
          source: "Environment",
          status: "dynamic",
          written: "computed per prompt build",
          injected: "system prompt stable Environment",
          purpose: "cwd, OS, git, shell facts",
        },
        {
          source: "Runtime modes",
          status: `permission=${settings.permission.mode}, fast=${settings.fastMode ? "on" : "off"}, effort=${settings.effort ?? "medium"}`,
          written: "settings or session runtime metadata",
          injected: "system prompt stable runtime sections",
          purpose: "execution policy and reasoning knobs",
        },
        {
          source: "Available Skills",
          status: `${skillRegistry.modelVisibleList().length} visible`,
          written: "skill/plugin discovery",
          injected: "system prompt stable Available Skills",
          purpose: "model-visible extension catalog",
        },
        {
          source: "Project Memory",
          status: `${memoryEntries.length} entr${memoryEntries.length === 1 ? "y" : "ies"}`,
          written: "/memory, /remember, auto extract",
          injected: "per-turn system-reminder; preview may show full prompt",
          purpose: "project durable semantic facts",
        },
        {
          source: "Session Memory",
          status: "per-session checkpoint",
          written: "after each successful turn",
          injected: "compact/autocompact summary prompt only",
          purpose: "conversation continuity after compact",
        },
        {
          source: "Session History",
          status: "daemon runtime store",
          written: "session events/messages/runs/tasks",
          injected: "/sessions, /resume, daemon recovery",
          purpose: "restore conversation state",
        },
        {
          source: "Output styles",
          status: `${outputStyles.length} style(s)`,
          written: "manual files",
          injected: "output style selection service",
          purpose: "presentation style",
        },
        {
          source: "Credentials",
          status: credentialsConfigured ? "configured" : "missing",
          written: "/auth login or provider setup",
          injected: "provider/auth resolution only",
          purpose: "API keys; never prompt context",
        },
      ];

      return {
        report: [
          "Context status:",
          `cwd: ${cwd}`,
          `config: ${getConfigDir()}`,
          `local_rules: ${getLocalRulesDir(cwd)}`,
          `project_memory: ${memoryDirectory}`,
          "",
          formatContextStatusTable(rows),
        ].join("\n"),
      };
    },
    async usage({ cwd, sessionId, refresh, previousContextWindow }) {
      if (sessionId && !refresh) {
        const cached = cache.get(sessionId);
        if (cached) {
          const snapshot: ContextUsageSnapshot = { ...cached, source: "session_cache" };
          return { snapshot, report: formatContextUsageReport(snapshot) };
        }
      }

      if (sessionId) {
        const assembleLive =
          options.assembleLive ?? getBoundContextUsageLiveAssembler();
        if (assembleLive) {
          const live = await assembleLive({
            sessionId,
            cwd,
            ...(previousContextWindow != null
              ? { previousContextWindow }
              : {}),
          });
          if (live) {
            return { snapshot: live, report: formatContextUsageReport(live) };
          }
        }
      }

      const settings = await readCurrentSettings(ref);
      const { skillRegistry } = await discoverVykorExtensions(cwd, settings);
      const limits = options.resolveModelLimits
        ? await options.resolveModelLimits({
            model: settings.model,
            providerHint: settings.provider,
          })
        : await resolveModelContextLimits({
            model: settings.model,
            providerHint: settings.provider,
            listProviders:
              options.listProviders ??
              (() => createDefaultModelService({ current: settings }).list()),
          });
      const segments = await buildPromptLedgerSegments({
        cwd,
        permissionMode: settings.permission.mode,
        fastMode: settings.fastMode,
        effort: settings.effort,
        passes: settings.passes,
        skillsList: skillRegistry.modelVisibleList(),
      });
      const snapshot = assembleContextUsageSnapshot({
        segments,
        model: settings.model,
        contextWindow: limits.contextWindow,
        outputLimit: limits.outputLimit,
        source: "static_only",
        modelSwitch:
          previousContextWindow != null
            ? { previousContextWindow }
            : undefined,
        extraTips: [createTip("conversation_omitted")],
      });
      return { snapshot, report: formatContextUsageReport(snapshot) };
    },
  };
  return service;
}

function formatPromptLayersReport(
  layers: PromptLayers,
  previewChars: number,
  diagnostics: PersonalPromptFileDiagnostic[],
): string {
  const sectionPreviewChars = 350;
  const prompt = renderPromptLayers(layers);
  const preview = prompt.length > previewChars
    ? `${prompt.slice(0, previewChars)}\n... (truncated)`
    : prompt;
  const section = (name: keyof PromptLayers) => {
    const values = layers[name].filter((value) => value.trim());
    if (values.length === 0) return `[${name}]\n(empty)`;
    const previews = values.map((value, index) => {
      const trimmed = value.trim();
      const text = trimmed.length > sectionPreviewChars
        ? `${trimmed.slice(0, sectionPreviewChars)}\n... (truncated)`
        : trimmed;
      return `section ${index + 1}:\n${text}`;
    });
    return `[${name}]\n${previews.join("\n\n")}`;
  };
  const divider = "-".repeat(60);
  return [
    "Current system prompt layers:",
    `- stable: ${layers.stable.length} section(s), ${layerCharCount(layers.stable)} characters`,
    `- context: ${layers.context.length} section(s), ${layerCharCount(layers.context)} characters`,
    `- volatile: ${layers.volatile.length} section(s), ${layerCharCount(layers.volatile)} characters`,
    divider,
    section("stable"),
    divider,
    section("context"),
    divider,
    section("volatile"),
    divider,
    "Flat preview:",
    preview,
    ...(diagnostics.length > 0 ? [divider, formatPersonalPromptDiagnostics(diagnostics)] : []),
    divider,
    `Total length: ${prompt.length} characters`,
  ].join("\n");
}

function layerCharCount(parts: string[]): number {
  return parts.filter((part) => part.trim()).join("\n\n").length;
}

function formatContextStatusTable(rows: ContextStatusRow[]): string {
  const headers = ["Source", "Status", "Written", "Injected / read", "Purpose"];
  const body = rows.map((row) => [row.source, row.status, row.written, row.injected, row.purpose]);
  const widths = headers.map((header, index) =>
    Math.max(header.length, ...body.map((row) => row[index]!.length)));
  const formatRow = (cells: string[]) =>
    `| ${cells.map((cell, index) => cell.padEnd(widths[index]!)).join(" | ")} |`;
  return [
    formatRow(headers),
    formatRow(widths.map((width) => "-".repeat(width))),
    ...body.map(formatRow),
  ].join("\n");
}

function diagnosticStatus(item: PersonalPromptFileDiagnostic | undefined): string {
  if (!item) return "unknown";
  const flags = [
    item.truncated ? "truncated" : "",
    item.issues.length ? `${item.issues.length} issue(s)` : "",
  ].filter(Boolean);
  return flags.length ? `${item.status} (${flags.join(", ")})` : item.status;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}
