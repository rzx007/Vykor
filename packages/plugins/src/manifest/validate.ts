import { loadNativeAppMetadata } from "../components/apps.js";
import { loadDesktopContributions } from "../components/desktop.js";
import { lstat, realpath } from "node:fs/promises";
import { inspectAppearanceImage } from "@vykor/plugin-contracts/appearance-image";
import { join } from "node:path";
import type { PluginDiagnostic } from "../shared/diagnostics.js";
import { NativePluginPathError, resolveNativePluginPath } from "../installation/paths.js";
import {
  type NativePluginComponentKind,
  type NativePluginValidationResult,
  type ValidatedNativePlugin,
} from "../shared/types.js";
import { componentKinds, parseDeclaration, pluginManifestSchema, type PluginManifest } from "./schema.js";
import { readPluginFileBytes } from "../components/safe-files.js";
import { verifyServices } from "./services.js";

export type { NativePluginValidationResult } from "../shared/types.js";

const MANIFEST_RELATIVE_PATH = join(".vykor-plugin", "plugin.json");

interface ComponentSource {
  kind: NativePluginComponentKind;
  declaredPath: string;
}

function getComponentSources(manifest: PluginManifest): ComponentSource[] {
  const sources: ComponentSource[] = [];
  for (const kind of componentKinds) {
    const declarations = manifest.components[kind];
    if (declarations === undefined) continue;
    for (const declaration of declarations) {
      sources.push({
        kind,
        declaredPath: typeof declaration === "string" ? declaration : declaration.entry,
      });
    }
  }
  return sources;
}

function invalid(diagnostics: PluginDiagnostic[], rootManifest?: PluginManifest): NativePluginValidationResult {
  return { status: "invalid", ...(rootManifest ? { rootManifest } : {}), diagnostics };
}

/** 只接受 `.vykor-plugin/plugin.json`，并验证所有声明组件的真实路径边界。 */
export async function validateNativePlugin(root: string, options: { allowKernel?: boolean } = {}): Promise<NativePluginValidationResult> {
  const manifestPath = join(root, MANIFEST_RELATIVE_PATH);
  let source: string;
  try {
    source = (await readPluginFileBytes(root, "./.vykor-plugin/plugin.json", 2 * 1024 * 1024)).bytes.toString("utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return invalid([
      {
        severity: "error",
        phase: "parse",
        code: code === "ENOENT" ? "native_manifest_missing" : "native_manifest_unreadable",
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
    raw = parseDeclaration(source);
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

  if (raw && typeof raw === "object" && "components" in raw && raw.components &&
      typeof raw.components === "object" && Object.hasOwn(raw.components, "ui")) {
    return invalid([{ severity: "error", phase: "validate", code: "plugin_ui_retired", component: "ui",
      message: "components.ui has retired. Use views in the v3 plugin manifest for desktop pages." }]);
  }
  const parsed = pluginManifestSchema.safeParse(raw);
  if (!parsed.success) {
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
  const manifest = parsed.data;
  const views = Object.values(manifest.views ?? {});
  const needsKernel = !!(manifest.service || manifest.extensionPoints || manifest.contributes ||
    views.some(view => view.inject || view.provides));
  if (needsKernel && (!options.allowKernel || Object.keys(manifest.components).length ||
    views.some(view => view.mcpApp !== undefined))) {
    return invalid([{ severity: "error", phase: "validate", code: "plugin_kernel_invalid",
      message: "Service declarations require a trusted local package without runtime components or MCP Apps." }]);
  }
  if (manifest.icon?.startsWith("./")) {
    try {
      const { bytes } = await readPluginFileBytes(root, manifest.icon, 768 * 1024 - 64, "binary");
      const image = inspectAppearanceImage(bytes);
      if (!image) throw new Error("Invalid image");
      manifest.icon = "data:" + image.mime + ";base64," + bytes.toString("base64");
    } catch {
      return invalid([{ severity: "error", phase: "validate", code: "plugin_icon_invalid", message: "Invalid package icon." }]);
    }
  }
  const seenSources = new Map<string, ComponentSource>();
  for (const sourceDeclaration of getComponentSources(parsed.data)) {
    let resolvedPath: string;
    try {
      resolvedPath = await resolveNativePluginPath(root, sourceDeclaration.declaredPath);
    } catch (error) {
      const pathError = error instanceof NativePluginPathError ? error : undefined;
      diagnostics.push({
        severity: "error",
        phase: "validate",
        code:
          pathError?.code === "path_outside_root"
            ? "component_path_outside_root"
            : "component_path_invalid",
        message: pathError?.message ?? `Cannot resolve component path: ${String(error)}`,
        pluginId: parsed.data.id,
        component: sourceDeclaration.kind,
        path: sourceDeclaration.declaredPath,
      });
      continue;
    }

    const canonicalPath = await realpath(resolvedPath).catch(() => resolvedPath);
    const canonicalKey = process.platform === "win32" ? canonicalPath.toLowerCase() : canonicalPath;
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

  if (diagnostics.some((diagnostic) => diagnostic.severity === "error")) return invalid(diagnostics, parsed.data);

  const plugin: ValidatedNativePlugin = {
    root: await realpath(root),
    manifestPath: await realpath(manifestPath),
    manifest: parsed.data,
  };
  if (manifest.views) {
    plugin.desktop = await loadDesktopContributions(plugin);
    if (plugin.desktop.appPages.length || plugin.desktop.diagnostics.some(d => d.code === "plugin_app_invalid_definition")) {
      const apps = await loadNativeAppMetadata(plugin);
      if (apps.status !== "loaded") return invalid(apps.diagnostics, manifest);
      plugin.hasInlineMcpApps = true;
    }
    const noUsableEntry = !plugin.desktop.contributions.length && !Object.keys(manifest.components).length;
    diagnostics.push(...plugin.desktop.diagnostics.map((issue): PluginDiagnostic => ({
      ...issue,
      component: issue.placement ?? "desktop",
      // An ignored view must never contribute permissions to the install prompt.
      severity: noUsableEntry || issue.code === "desktop_settings_invalid" || (issue.id && manifest.views?.[issue.id]?.permissions)
        ? "error" : "warning",
      phase: "validate",
    })));
    if (diagnostics.some(d => d.severity === "error")) return invalid(diagnostics, manifest);
  }
  if (needsKernel) {
    try { plugin.kernel = await verifyServices(plugin); }
    catch (error) {
      return invalid([{ severity: "error", phase: "validate", code: "plugin_kernel_invalid", message: String(error) }]);
    }
  }
  return { status: "valid", plugin, diagnostics };
}
