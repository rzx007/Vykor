import type { PluginDiagnostic } from "./diagnostics.js";
import type { HookDefinition, McpServerConfig } from "@vykor/host-config";
import type { AgentDefinition } from "@vykor/coordinator/definitions";
import type { SkillDefinition } from "@vykor/skills";
import type { PluginManifest } from "../manifest/schema.js";

export type NativePluginComponentKind = keyof PluginManifest["components"];
export type NativeToolComponent = Exclude<NonNullable<PluginManifest["components"]["tools"]>[number], string>;

export interface NativeToolMetadata {
  /** Manifest-relative entry kept for diagnostics and display. */
  declaredEntry: string;
  /** Canonical absolute entry path. Only the isolated Tool Host may import it. */
  entryPath: string;
  runtime: "node" | "wasm";
  requestedPermissions: string[];
  effectivePermissions: VykorPluginPermissions;
}

export type VykorPluginPermissions = NonNullable<PluginManifest["permissions"]>;

export interface ValidatedNativePlugin {
  root: string;
  manifestPath: string;
  manifest: PluginManifest;
  desktop?: import("../components/desktop.js").LoadedDesktopContributions;
  hasInlineMcpApps?: true;
  kernel?: import("../manifest/services.js").VerifiedPackage;
}

export interface NativePluginValidationResult {
  status: "valid" | "invalid";
  plugin?: ValidatedNativePlugin;
  /** Informational, schema-checked manifest only; never authorizes component loading. */
  rootManifest?: PluginManifest;
  diagnostics: PluginDiagnostic[];
}

export interface PluginComponentResult<T> {
  status: "loaded" | "unsupported" | "invalid" | "blocked";
  value?: T;
  diagnostics: PluginDiagnostic[];
}

export interface NativePluginComponents {
  desktop?: PluginComponentResult<import("../components/desktop.js").LoadedDesktopContributions>;
  skills?: PluginComponentResult<SkillDefinition[]>;
  agents?: PluginComponentResult<AgentDefinition[]>;
  hooks?: PluginComponentResult<HookDefinition[]>;
  mcpServers?: PluginComponentResult<Record<string, McpServerConfig>>;
  tools?: PluginComponentResult<NativeToolMetadata[]>;
  apps?: PluginComponentResult<import("../components/apps.js").NativeAppMetadata[]>;
  unsupported?: Partial<Record<NativePluginComponentKind, PluginComponentResult<never>>>;
}

export interface LoadedNativePlugin {
  manifest: PluginManifest;
  root: string;
  status: "loaded" | "degraded";
  components: NativePluginComponents;
  diagnostics: PluginDiagnostic[];
}
