import type { PluginAppMcpDeclaration, PluginAppNativeDeclaration } from "./manifest.js";

export interface PluginAISettings {
  modelEnabled: boolean;
  assistantEnabled: boolean;
  model?: string;
  dailyTokens?: number;
  background?: boolean;
  profile?: boolean;
  projects?: { projectId: string; facts?: boolean; memory?: boolean }[];
  skills?: string[];
  tools?: "CurrentTime"[];
  mcp?: { server: string; methods: string[] }[];
}

/** Offline desktop contributions. Paths are relative to the package root. */
export const DESKTOP_COMPOSER_PLACEMENTS = [
  "composer.above",
  "composer.toolbar.left",
  "composer.toolbar.right",
] as const;
export type DesktopComposerPlacement = (typeof DESKTOP_COMPOSER_PLACEMENTS)[number];
export function isDesktopComposerPlacement(placement: string): placement is DesktopComposerPlacement {
  return DESKTOP_COMPOSER_PLACEMENTS.some((position) => position === placement);
}
export const DESKTOP_PLACEMENTS = [
  "start.visual",
  "shell.floating",
  "appearance.theme",
  "shell.brand",
  "conversation.view",
  "tools.panel",
  "conversation.header.actions",
  ...DESKTOP_COMPOSER_PLACEMENTS,
  "settings.extension",
  "main.page",
] as const;
export type DesktopPlacement = (typeof DESKTOP_PLACEMENTS)[number];
export const DESKTOP_SIDEBAR_ICONS = [
  "layout-dashboard",
  "panels-top-left",
  "book-open",
] as const;
export type DesktopSidebarIcon = (typeof DESKTOP_SIDEBAR_ICONS)[number];
export const DESKTOP_CAPABILITIES = [
  "render",
  "session.readSummary",
  "session.readContent",
  "navigation.revealMessage",
  "composer.insert",
  "files.download",
] as const;
export type DesktopCapability = (typeof DESKTOP_CAPABILITIES)[number];
/** The grant allows reading declared component bytes. Desktop mounts isolated HTML views. */
export const DESKTOP_PERMISSIONS = [...DESKTOP_CAPABILITIES, "nativeComponent"] as const;
export type DesktopPermission = (typeof DESKTOP_PERMISSIONS)[number];

/** Rendering is required; the user can independently decline each data or action grant. */
export function isOptionalPluginPermission(permission: string): boolean {
  if (permission === "ai:model?" || permission === "ai:assistant?") return true;
  return DESKTOP_CAPABILITIES.some(
    (capability) =>
      capability !== "render" && permission === "desktop:" + capability,
  );
}

export interface DesktopSettingField {
  id: string;
  title: string;
  type: "boolean" | "text" | "number" | "enum";
  default: string | number | boolean;
  options?: string[];
}
export function isDesktopSettingValue(
  field: DesktopSettingField,
  value: unknown,
): value is string | number | boolean {
  switch (field.type) {
    case "boolean":
      return typeof value === "boolean";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "text":
      return typeof value === "string" && value.length <= 4096;
    case "enum":
      return (
        typeof value === "string" && field.options?.includes(value) === true
      );
  }
}
export const DESKTOP_UI_FONTS = ["system", "segoe-ui", "inter"] as const;
export const DESKTOP_CODE_FONTS = [
  "system",
  "cascadia-code",
  "cascadia-mono",
  "geist-mono",
  "consolas",
] as const;
export const DESKTOP_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;
interface DesktopSlot<C extends DesktopCapability = "render"> {
  id: string;
  title: string;
  capabilities?: C[];
}
interface DesktopPage<C extends DesktopCapability = "render"> extends DesktopSlot<C> {
  html: string;
  stateVersion?: number;
}
type DesktopSessionPage =
  | (DesktopPage<DesktopCapability> & { mcpApp?: never })
  | (DesktopSlot & { html: string; mcpApp: PluginAppNativeDeclaration })
  | (DesktopSlot & { html?: never; mcpApp: PluginAppMcpDeclaration });
interface DesktopAction extends DesktopSlot {
  icon: string;
  targetId: string;
}
interface DesktopThemePalette<Color extends string> {
  background?: Color;
  foreground?: Color;
}
export interface DesktopThemeValues<Color extends string = `#${string}`> {
  colors?: { light?: DesktopThemePalette<Color>; dark?: DesktopThemePalette<Color> };
  uiFont?: (typeof DESKTOP_UI_FONTS)[number];
  codeFont?: (typeof DESKTOP_CODE_FONTS)[number];
}
export interface DesktopSidebarNavigation {
  position: "sidebar";
  icon: DesktopSidebarIcon;
}

type DesktopComposerItem = (DesktopAction & { component?: never }) | {
  id: string;
  title: string;
  component: string;
  targetId?: never;
  icon?: never;
};

export interface DesktopSlotDeclarations extends Record<DesktopComposerPlacement, DesktopComposerItem> {
  "start.visual": DesktopSlot & {
    cover?: string;
    supportsReducedMotion?: boolean;
    stateVersion?: number;
  } & ({ html: string; image?: never } | { image: string; html?: never });
  "shell.floating": (
    | (DesktopPage & { followSession?: false })
    | (DesktopPage<DesktopCapability> & { followSession: true })
  ) & { defaultSize?: { width: number; height: number } };
  "appearance.theme": DesktopSlot & DesktopThemeValues<string>;
  "shell.brand": DesktopSlot & { name?: string; image?: string };
  "conversation.view": DesktopSessionPage;
  "tools.panel": DesktopSessionPage;
  "conversation.header.actions": DesktopAction;
  "settings.extension": DesktopPage;
  "main.page": DesktopPage<"render" | "files.download"> & { navigation: DesktopSidebarNavigation };
}
/** Desktop declarations grouped by the host after indexing the root manifest views. */
export type DesktopSlots = { [P in DesktopPlacement]?: DesktopSlotDeclarations[P][] };

export interface DesktopContributionResource {
  resourceId: string;
  mimeType: "image/png" | "image/gif" | "image/webp" | "text/html" | "text/javascript";
  sha256: string;
}
export interface DesktopContributionDescription extends DesktopThemeValues {
  id: string;
  title: string;
  placement: DesktopPlacement;
  requiredCapabilities: string[];
  mcpApp?: true;
  html?: DesktopContributionResource;
  component?: DesktopContributionResource;
  image?: DesktopContributionResource;
  cover?: DesktopContributionResource;
  name?: string;
  supportsReducedMotion?: boolean;
  stateVersion?: number;
  defaultSize?: { width: number; height: number };
  followSession?: boolean;
  targetId?: string;
  icon?: string;
  navigation?: DesktopSidebarNavigation;
}
export interface DesktopContributionEntry extends DesktopContributionDescription {
  pluginDisplayName?: string;
  pluginId: string;
  scope: "managed" | "user";
  version: string;
  packageDigest: string;
  approvedCapabilities: string[];
  /** Present even when a kernel service page only consumes services. Absent for ordinary desktop slots. */
  pageServices?: Record<string, string[]>;
  /** Approved platform AI dependencies, keyed by the local page's declared alias. */
  pageAI?: Record<string, string[]>;
  installation?: { installedAt: string; source?: string };
}
export interface DesktopContributionDiagnostic {
  pluginId: string;
  placement?: string;
  id?: string;
  code: string;
  message: string;
}
export interface DesktopContributionCatalog {
  revision: number;
  contributions: DesktopContributionEntry[];
  settingsByPlugin: Record<string, DesktopSettingField[]>;
  diagnostics: DesktopContributionDiagnostic[];
}
export interface DesktopResourceRequest {
  pluginId: string;
  scope: DesktopContributionEntry["scope"];
  resourceId: string;
  expectedPackageDigest: string;
}

interface DesktopSlotCandidate {
  placement: DesktopPlacement;
  id: string;
  declaration: Record<string, unknown>;
}
type ManifestIssue = Omit<DesktopContributionDiagnostic, "pluginId">;

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Group a plugin's named views for slot validation. IDs come exclusively from the record keys. */
export function indexDesktopSlots(value: {
  name: string;
  views?: Record<string, { slot: DesktopPlacement; entry?: string; permissions?: DesktopCapability[]; title?: string; inject?: unknown; provides?: unknown }>;
  settings?: unknown[];
}): {
  candidates: DesktopSlotCandidate[];
  diagnostics: ManifestIssue[];
  settings?: DesktopSettingField[];
} {
  const candidates: DesktopSlotCandidate[] = [];
  const diagnostics: ManifestIssue[] = [];
  for (const [id, view] of Object.entries(value.views ?? {})) {
    const { slot: placement, entry, permissions, inject, provides, ...fields } = view;
    const declaration: Record<string, unknown> = { ...fields, id, title: view.title ?? value.name };
    if (entry) declaration.html = entry;
    if (permissions) declaration.capabilities = permissions;
    candidates.push({ placement, id, declaration });
  }
  if (value.settings !== undefined) {
    const settings = parseSettings(value.settings);
    if (settings) return { candidates, diagnostics, settings };
    diagnostics.push({
      code: "desktop_settings_invalid",
      message: "Invalid or duplicate desktop setting field.",
    });
  }
  return { candidates, diagnostics };
}

function parseSettings(input: unknown): DesktopSettingField[] | undefined {
  if (!Array.isArray(input) || input.length > 32) return;
  const fields: DesktopSettingField[] = [];
  for (const item of input) {
    if (
      !object(item) ||
      typeof item.id !== "string" ||
      !DESKTOP_ID.test(item.id) ||
      item.id in Object.prototype ||
      fields.some((field) => field.id === item.id) ||
      typeof item.title !== "string" ||
      !item.title.trim() ||
      item.title.length > 160 ||
      Object.keys(item).some(
        (key) => !["id", "type", "title", "default", "options"].includes(key),
      ) ||
      typeof item.type !== "string" ||
      !["boolean", "text", "number", "enum"].includes(item.type)
    )
      return;
    if (item.type === "enum") {
      if (
        !Array.isArray(item.options) ||
        !item.options.length ||
        item.options.length > 32 ||
        !item.options.every(
          (value) =>
            typeof value === "string" && value.trim() && value.length <= 160,
        ) ||
        new Set(item.options).size !== item.options.length
      )
        return;
    } else if (item.options !== undefined) return;
    const field = item as unknown as DesktopSettingField;
    if (!isDesktopSettingValue(field, field.default)) return;
    fields.push(field);
  }
  return fields;
}
export interface DesktopResourceResponse extends DesktopContributionResource {
  bytesBase64: string;
}

/** Workbench actions authorized for one ordinary plugin document. */
export function desktopSlotMethods(entry: DesktopContributionEntry, bound: boolean) {
  const methods = new Set(["settings.read", "state.read", "state.write"]);
  if (entry.placement !== "start.visual") methods.add("view.open");
  if (entry.requiredCapabilities.includes("desktop:files.download") &&
      entry.approvedCapabilities.includes("desktop:files.download")) methods.add("files.download");
  if (entry.placement === "settings.extension") methods.add("settings.write");
  if (entry.placement === "conversation.view" || entry.placement === "tools.panel" ||
      (entry.placement === "shell.floating" && entry.followSession)) {
    const has = (name: string) => entry.approvedCapabilities.includes("desktop:" + name);
    if (has("session.readSummary") || has("session.readContent")) methods.add("session.subscribe");
    if (has("session.readSummary")) methods.add("session.readSummary");
    if (has("session.readContent")) {
      methods.add("session.readMessages");
      methods.add("session.readTool");
      if (has("navigation.revealMessage")) methods.add("navigation.revealMessage");
    }
    if (bound && has("composer.insert")) methods.add("composer.insert");
  }
  return methods;
}

// Only the trusted desktop host can edit an installed plugin's grants.
export interface PluginAIEditor {
  revision: string;
  version: string;
  settings: PluginAISettings;
  capabilities: { model: boolean; assistant: boolean; background: boolean };
  models: string[];
  projects: { projectId: string; name: string }[];
  skills: string[];
  tools: "CurrentTime"[];
  mcp: { server: string; methods: string[] }[];
}

export type PluginAIRequest =
  | { pluginId: string }
  | { pluginId: string; revision: string; settings: PluginAISettings }
  | { pluginId: string; revision: string; discover: string };
