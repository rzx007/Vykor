import { loadNativeAppMetadata } from "../components/apps.js";
import { loadDesktopContributions } from "../components/desktop.js";
import { lstat, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { PluginDiagnostic } from "../shared/diagnostics.js";
import {
  NativePluginPathError,
  resolveNativePluginPath,
} from "../installation/paths.js";
import {
  NATIVE_PLUGIN_COMPONENT_KINDS,
  type NativePluginComponentKind,
  type NativePluginValidationResult,
  type NativeToolComponent,
  type VykorPluginManifestV1,
  type ValidatedNativePlugin,
} from "../shared/types.js";
import { VykorPluginManifestV1Schema } from "./schema-v1.js";

export type { NativePluginValidationResult } from "../shared/types.js";

const MANIFEST_RELATIVE_PATH = join(".vykor-plugin", "plugin.json");

interface ComponentSource {
  kind: NativePluginComponentKind;
  declaredPath: string;
}

function getComponentSources(
  manifest: VykorPluginManifestV1,
): ComponentSource[] {
  const sources: ComponentSource[] = [];
  for (const kind of NATIVE_PLUGIN_COMPONENT_KINDS) {
    const declarations = manifest.components[kind] as
      | Array<string | NativeToolComponent>
      | undefined;
    // The desktop loader diagnoses its own files and retains unrelated valid contributions.
    if (declarations === undefined || kind === "desktop")
      continue;
    for (const declaration of declarations) {
      sources.push({
        kind,
        declaredPath:
          typeof declaration === "string" ? declaration : declaration.entry,
      });
    }
  }
  return sources;
}

function invalid(
  diagnostics: PluginDiagnostic[],
  rootManifest?: VykorPluginManifestV1,
): NativePluginValidationResult {
  return {
    status: "invalid",
    ...(rootManifest ? { rootManifest } : {}),
    diagnostics,
  };
}

/** 只接受 `.vykor-plugin/plugin.json`，并验证所有声明组件的真实路径边界。 */
export async function validateNativePlugin(
  root: string,
): Promise<NativePluginValidationResult> {
  const manifestPath = join(root, MANIFEST_RELATIVE_PATH);
  let source: string;
  try {
    source = await readFile(manifestPath, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return invalid([
      {
        severity: "error",
        phase: "parse",
        code:
          code === "ENOENT"
            ? "native_manifest_missing"
            : "native_manifest_unreadable",
        message:
          code === "ENOENT"
            ? `Native manifest not found at ${MANIFEST_RELATIVE_PATH}`
            : `Native manifest cannot be read: ${String(error)}`,
        path: manifestPath,
      },
    ]);
  }

  let raw: unknown;
  try {
    raw = JSON.parse(source);
  } catch (error) {
    return invalid([
      {
        severity: "error",
        phase: "parse",
        code: "native_manifest_invalid_json",
        message: `Native manifest is not valid JSON: ${String(error)}`,
        path: manifestPath,
      },
    ]);
  }

  const parsed = VykorPluginManifestV1Schema.safeParse(raw);
  if (!parsed.success) {
    if (parsed.error.issues.some((issue) =>
      issue.code === "unrecognized_keys" && issue.path.length === 1 &&
      issue.path[0] === "components" && issue.keys.includes("ui")
    )) {
      return invalid([{
        severity: "error",
        phase: "validate",
        code: "plugin_ui_retired",
        message: "components.ui has retired. Use components.apps for tool pages or components.desktop for desktop views.",
        component: "ui",
        path: manifestPath,
      }]);
    }
    return invalid(
      parsed.error.issues.map((issue) => ({
        severity: "error",
        phase: "validate",
        code: "native_manifest_schema_invalid",
        message: issue.message,
        path: manifestPath,
        component: issue.path.join("."),
        details: { code: issue.code, path: issue.path },
      })),
    );
  }

  const diagnostics: PluginDiagnostic[] = [];
  const seenSources = new Map<string, ComponentSource>();
  for (const sourceDeclaration of getComponentSources(parsed.data)) {
    let resolvedPath: string;
    try {
      resolvedPath = await resolveNativePluginPath(
        root,
        sourceDeclaration.declaredPath,
      );
    } catch (error) {
      const pathError =
        error instanceof NativePluginPathError ? error : undefined;
      diagnostics.push({
        severity: "error",
        phase: "validate",
        code:
          pathError?.code === "path_outside_root"
            ? "component_path_outside_root"
            : "component_path_invalid",
        message:
          pathError?.message ??
          `Cannot resolve component path: ${String(error)}`,
        pluginId: parsed.data.id,
        component: sourceDeclaration.kind,
        path: sourceDeclaration.declaredPath,
      });
      continue;
    }

    const canonicalPath = await realpath(resolvedPath).catch(
      () => resolvedPath,
    );
    const canonicalKey =
      process.platform === "win32"
        ? canonicalPath.toLowerCase()
        : canonicalPath;
    const duplicate = seenSources.get(canonicalKey);
    if (duplicate !== undefined) {
      diagnostics.push({
        severity: "error",
        phase: "validate",
        code: "component_source_duplicate",
        message: `Component source duplicates ${duplicate.kind}:${duplicate.declaredPath}`,
        pluginId: parsed.data.id,
        component: sourceDeclaration.kind,
        path: sourceDeclaration.declaredPath,
      });
    } else {
      seenSources.set(canonicalKey, sourceDeclaration);
    }

    try {
      await lstat(resolvedPath);
    } catch (error) {
      diagnostics.push({
        severity: "error",
        phase: "validate",
        code: "component_path_missing",
        message: `Declared component source does not exist: ${sourceDeclaration.declaredPath}`,
        pluginId: parsed.data.id,
        component: sourceDeclaration.kind,
        path: sourceDeclaration.declaredPath,
        details: String(error),
      });
    }
  }

  if (diagnostics.some((diagnostic) => diagnostic.severity === "error"))
    return invalid(diagnostics, parsed.data);

  const plugin: ValidatedNativePlugin = {
    root: await realpath(root),
    manifestPath: await realpath(manifestPath),
    manifest: parsed.data,
  };
  if (plugin.manifest.components.apps) {
    const apps = await loadNativeAppMetadata(plugin);
    if (apps.status !== "loaded")
      return invalid(apps.diagnostics, plugin.manifest);
  }
  if (plugin.manifest.components.desktop) {
    plugin.desktop = await loadDesktopContributions(plugin);
    if (
      Object.keys(plugin.manifest.components).length === 1 &&
      !plugin.desktop.contributions.length
    ) {
      return invalid(
        plugin.desktop.diagnostics.map((issue) => ({
          ...issue,
          component: issue.placement ?? "desktop",
          severity: "error",
          phase: "validate",
        })),
        plugin.manifest,
      );
    }
  }
  return { status: "valid", plugin, diagnostics };
}
