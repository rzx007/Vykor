import type { PluginAppMcpDeclaration, PluginAppNativeDeclaration } from "./manifest.js";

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
] as const;
export type DesktopCapability = (typeof DESKTOP_CAPABILITIES)[number];
/** The grant allows reading declared component bytes. Desktop mounts isolated HTML views. */
export const DESKTOP_PERMISSIONS = [...DESKTOP_CAPABILITIES, "nativeComponent"] as const;
export type DesktopPermission = (typeof DESKTOP_PERMISSIONS)[number];

/** Rendering is required; the user can independently decline each data or action grant. */
export function isOptionalDesktopPermission(permission: string): boolean {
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
  "main.page": DesktopPage & { navigation: DesktopSidebarNavigation };
}
export interface DesktopContributionManifest {
  schemaVersion: 1;
  slots: { [P in DesktopPlacement]?: DesktopSlotDeclarations[P][] };
  settings?: DesktopSettingField[];
}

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

function hasMcpApp(value: unknown): boolean {
  return object(value) && Object.hasOwn(value, "mcpApp");
}

function hasMcpAppSlot(value: unknown): boolean {
  return Array.isArray(value) ? value.some(hasMcpApp) : hasMcpApp(value);
}

/** Validate the version and reserve IDs across slots before any files are opened. */
export function indexDesktopSlots(value: unknown): {
  candidates: DesktopSlotCandidate[];
  diagnostics: ManifestIssue[];
  settings?: DesktopSettingField[];
} {
  const candidates: DesktopSlotCandidate[] = [];
  const diagnostics: ManifestIssue[] = [];
  const hasAppPages = () => object(value) && object(value.slots) && Object.values(value.slots).some(hasMcpAppSlot);
  if (
    !object(value) ||
    value.schemaVersion !== 1 ||
    !object(value.slots) ||
    Object.keys(value).some(
      (key) => key !== "schemaVersion" && key !== "slots" && key !== "settings",
    )
  ) {
    return {
      candidates,
      diagnostics: [
        {
          code: hasAppPages() ? "plugin_app_invalid_definition" : "desktop_manifest_invalid",
          message: "Expected a version 1 desktop manifest with slots.",
        },
      ],
    };
  }
  if (Object.keys(value.slots).length > 64)
    return {
      candidates,
      diagnostics: [
        {
          code: hasAppPages() ? "plugin_app_invalid_definition" : "desktop_manifest_too_large",
          message: "Too many desktop slots.",
        },
      ],
    };
  const counts = new Map<string, number>();
  for (const declarations of Object.values(value.slots)) {
    if (!Array.isArray(declarations)) continue;
    for (const entry of declarations) {
      if (object(entry) && typeof entry.id === "string")
        counts.set(entry.id, (counts.get(entry.id) ?? 0) + 1);
    }
  }
  if (
    counts.size > 256 ||
    Object.values(value.slots).reduce<number>(
      (n, slot) => n + (Array.isArray(slot) ? slot.length : 0),
      0,
    ) > 256
  ) {
    return {
      candidates,
      diagnostics: [
        {
          code: hasAppPages() ? "plugin_app_invalid_definition" : "desktop_manifest_too_large",
          message: "Desktop manifests accept at most 256 contributions.",
        },
      ],
    };
  }
  for (const [placement, entries] of Object.entries(value.slots)) {
    if (!(DESKTOP_PLACEMENTS as readonly string[]).includes(placement)) {
      diagnostics.push({
        ...(/^[a-z][a-z0-9.]{0,79}$/.test(placement) ? { placement } : {}),
        code: hasMcpAppSlot(entries) ? "plugin_app_invalid_definition" : "desktop_slot_unknown",
        message: "Unknown desktop slot.",
      });
      continue;
    }
    if (!Array.isArray(entries) || !entries.length) {
      diagnostics.push({
        placement,
        code: hasMcpAppSlot(entries) ? "plugin_app_invalid_definition" : "desktop_slot_invalid",
        message: "Slot must contain a non-empty list.",
      });
      continue;
    }
    for (const declaration of entries) {
      if (
        !object(declaration) ||
        typeof declaration.id !== "string" ||
        !DESKTOP_ID.test(declaration.id)
      ) {
        diagnostics.push({
          placement,
          code: hasMcpApp(declaration) ? "plugin_app_invalid_definition" : "desktop_id_invalid",
          message: "Invalid desktop contribution ID.",
        });
      } else if (counts.get(declaration.id) !== 1) {
        diagnostics.push({
          placement,
          id: declaration.id,
          code: hasMcpApp(declaration) ? "plugin_app_invalid_definition" : "desktop_id_duplicate",
          message: "Desktop contribution ID must be unique in its plugin.",
        });
      } else {
        candidates.push({
          placement: placement as DesktopPlacement,
          id: declaration.id,
          declaration,
        });
      }
    }
  }
  if (!diagnostics.length && !candidates.length)
    diagnostics.push({
      code: "desktop_manifest_empty",
      message: "Desktop manifest contains no contributions.",
    });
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
