import { isOptionalPluginPermission } from "@vykor/plugin-contracts/desktop";
import { platformAIService } from "@vykor/plugin-contracts/manifest";
import { createHash, randomUUID } from "node:crypto";
import type { VerifiedPackage } from "../manifest/services.js";
import type { InstalledPluginStoreV1 } from "./store.js";
import type { PluginManifest } from "../manifest/schema.js";
import {
  getInstalledPluginStorePath,
  getPluginCacheDir,
} from "@vykor/host-config";
import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { validateNativePlugin } from "../manifest/validate.js";
import type { PluginDiagnostic } from "../shared/diagnostics.js";
import {
  computePluginBehaviorDigest,
  materializePluginCache,
} from "./cache.js";
import {
  installedPluginKey,
  updateInstalledPluginStore,
  readInstalledPluginStore,
  withPluginInstallationLock,
  prunePluginInstallOperations,
  type StoredPluginInstallOperation,
  type InstalledPluginRecord,
} from "./store.js";

export function kernelSource(root: string) {
  return createHash("sha256").update(process.platform === "win32" ? root.toLowerCase() : root).digest("hex");
}

export function requestedPluginPermissions(manifest: PluginManifest): string[] {
  const result = new Set<string>();
  if (manifest.service) result.add("kernel:activate");
  const views = Object.values(manifest.views ?? {});
  if (manifest.settings?.length) result.add("desktop:render");
  for (const view of views) {
    if (!view.mcpApp) result.add("desktop:render");
    if (view.component) result.add("desktop:nativeComponent");
    for (const permission of view.permissions ?? []) result.add("desktop:" + permission);
  }
  for (const [category, permissions] of Object.entries(manifest.permissions ?? {})) {
    for (const permission of permissions ?? []) result.add(`${category}:${permission}`);
  }
  for (const tool of manifest.components?.tools ?? []) {
    if (typeof tool !== "string") for (const permission of tool.permissions ?? []) result.add(`tool:${permission}`);
  }
  if (views.some(view => view.mcpApp !== undefined)) {
    result.add("ui:render");
    result.add("ui:invoke-own-tools");
  }
  const aiPermissionOptional = new Map<string, boolean>();
  const injections = [
    ...Object.values(manifest.service?.inject ?? {}),
    ...views.flatMap(view => Object.values(view.inject ?? {})),
  ];
  for (const dependency of injections) {
    const service = platformAIService(dependency.contract);
    if (service) {
      const permission = "ai:" + service;
      aiPermissionOptional.set(permission, (aiPermissionOptional.get(permission) ?? true) && dependency.optional === true);
    }
  }
  for (const [permission, optional] of aiPermissionOptional) result.add(optional ? `${permission}?` : permission);
  return [...result].sort();
}

export function pluginRequiresPermissionReview(requested: readonly string[], previous: readonly string[] = []): boolean {
  return requested.some(permission => isOptionalPluginPermission(permission) || !previous.includes(permission));
}

/** An empty submission can reuse previous required-only approval on supported install paths. */
export function resolvePluginPermissionApproval(
  requested: readonly string[],
  supplied: readonly string[],
  previous?: readonly string[],
) {
  const reused = supplied.length === 0 && requested.length > 0 && previous !== undefined &&
    !pluginRequiresPermissionReview(requested, previous);
  const approved = [...new Set(reused ? requested : supplied)].sort();
  const missing = requested.filter(permission => !isOptionalPluginPermission(permission) && !approved.includes(permission));
  const unknown = approved.filter(permission => !requested.includes(permission));
  return { approved, missing, unknown, reused };
}

export type PublishPluginInstall = (
  previous: InstalledPluginRecord | undefined,
  commit: () => Promise<InstalledPluginStoreV1>,
  target: { candidate?: { pkg: VerifiedPackage; source: string }; id: string; action: "install" | "enable" | "disable" | "uninstall"; verifyCurrent(): Promise<void> },
) => Promise<InstalledPluginStoreV1>;

export type PluginInstallCommitCheck = (
  previous: InstalledPluginRecord | undefined,
) => Promise<void>;

export type PreparePluginPublication = (
  previous: InstalledPluginRecord | undefined,
  pluginId: string,
  verifyCurrent: () => Promise<void>,
) => Promise<{ release?(): void; publishInstallation?: PublishPluginInstall } | undefined>;

export interface InstallLocalNativePluginInput {
  provenance?: import("@vykor/plugin-contracts/marketplace").MarketplaceProvenance;
  operation?: StoredPluginInstallOperation;
  allowSourceChange?: boolean;
  reuseApprovedPermissions?: boolean;
  /** Reserve the plugin, verify the record, and stop the old backend before taking shared locks. */
  beforePublish?: PreparePluginPublication;
  /** Check the source and caller authority before maintenance and again at publication. */
  validateBeforeCommit?: PluginInstallCommitCheck;
  sourcePath: string;
  scope: "user";
  cwd: string;
  approvedPermissions: string[];
  cacheDir?: string;
  storePath?: string;
  expectedSourceDigest?: string;
  allowKernel?: boolean;
  link?: boolean;
}
export type InstallLocalNativePluginResult =
  | {
      status: "installed";
      record: InstalledPluginRecord;
      diagnostics: PluginDiagnostic[];
    }
  | { status: "blocked" | "invalid"; diagnostics: PluginDiagnostic[] };

class ReusedPluginApprovalRevoked extends Error {
  constructor(readonly pluginId: string) {
    super("Previously approved permissions were revoked; preview and approve again");
  }
}

export async function installLocalNativePlugin(
  input: InstallLocalNativePluginInput,
): Promise<InstallLocalNativePluginResult> {
  try {
    return await installNativePlugin(input);
  } catch (error) {
    if (!(error instanceof ReusedPluginApprovalRevoked)) throw error;
    return {
      status: "blocked",
      diagnostics: [
        {
          severity: "error",
          phase: "install",
          code: "plugin_permissions_not_approved",
          message: error.message,
          pluginId: error.pluginId,
        },
      ],
    };
  }
}
async function installNativePlugin(
  input: InstallLocalNativePluginInput,
): Promise<InstallLocalNativePluginResult> {
  const suppliedScope = (input as { scope?: unknown }).scope;
  if (suppliedScope !== "user")
    return {
      status: "blocked",
      diagnostics: [
        {
          severity: "error",
          phase: "install",
          code: "plugin_scope_not_supported",
          message: `Native Plugins can only be installed for the user; received scope '${String(suppliedScope)}'`,
        },
      ],
    };
  const sourcePath = await realpath(resolve(input.sourcePath));
  const validation = await validateNativePlugin(sourcePath, { allowKernel: input.allowKernel });
  if (validation.status === "invalid" || !validation.plugin)
    return { status: "invalid", diagnostics: validation.diagnostics };
  const { plugin } = validation;
  const { manifest, kernel } = validation.plugin;
  if (kernel && (input.link || !input.expectedSourceDigest || input.provenance)) {
    return { status: "blocked", diagnostics: [{ severity: "error", phase: "install", code: "plugin_kernel_invalid",
      message: "Expected a pinned local package" }] };
  }
  const requested = requestedPluginPermissions(manifest);
  const { approved, missing, unknown } = resolvePluginPermissionApproval(requested, input.approvedPermissions);
  if (unknown.length || missing.length)
    return {
      status: "blocked",
      diagnostics: [
        {
          severity: "error",
          phase: "install",
          code: "plugin_permissions_not_approved",
          message: `Permission approval mismatch; missing=[${missing.join(", ")}], unknown=[${unknown.join(", ")}]`,
          pluginId: validation.plugin.manifest.id,
          details: { requested, approved, missing, unknown },
        },
      ],
    };

  const digest = kernel?.digest ?? await computePluginBehaviorDigest(sourcePath);
  if (input.expectedSourceDigest !== undefined && digest !== input.expectedSourceDigest) return { status: "blocked", diagnostics: [{
    severity: "error", phase: "install", code: "plugin_local_source_changed",
    message: "The plugin directory changed after preview. Preview it again before installing.",
  }] };

  const storePath = input.storePath ?? getInstalledPluginStorePath();
  const current = await readInstalledPluginStore(storePath);
  const id = plugin.manifest.id;
  if (
    Object.values(current.plugins).some(
      (record) => record.id === id && record.scope === "managed",
    )
  )
    return {
      status: "blocked",
      diagnostics: [
        {
          severity: "error",
          phase: "install",
          code: "plugin_managed_conflict",
          message: "Managed plugin cannot be replaced",
          pluginId: id,
        },
      ],
    };
  const key = installedPluginKey({ id, scope: input.scope });
  const checkReusedApproval = (previous: InstalledPluginRecord | undefined) => {
    if (
      input.reuseApprovedPermissions &&
      approved.some((permission) => !previous?.approvedPermissions.includes(permission))
    ) {
      throw new ReusedPluginApprovalRevoked(id);
    }
  };
  const previous = current.plugins[key];
  checkReusedApproval(previous);
  const source = kernel && kernelSource(sourcePath);
  const sameSource = previous?.kernel?.source === source &&
    previous?.provenance?.sourceId === input.provenance?.sourceId &&
    previous?.provenance?.catalogUrl === input.provenance?.catalogUrl;
  if (
    previous &&
    (previous.kernel || kernel || previous.provenance || input.provenance) &&
    !sameSource &&
    !input.allowSourceChange
  )
    return {
      status: "blocked",
      diagnostics: [
        {
          severity: "error",
          phase: "install",
          code: "plugin_source_confirmation_required",
          message: "Changing plugin source requires explicit confirmation",
          pluginId: id,
        },
      ],
    };
  await input.validateBeforeCommit?.(previous);
  const publication = await input.beforePublish?.(previous, id, async () => {
    assertCurrent(await readInstalledPluginStore(storePath));
  });
  try {
    const publish = publication?.publishInstallation;
    return await withPluginInstallationLock(storePath, () => commit(publish));
  } finally {
    publication?.release?.();
  }

  function assertCurrent(store: Awaited<ReturnType<typeof readInstalledPluginStore>>) {
    const record = store.plugins[key];
    checkReusedApproval(record);
    if (!isDeepStrictEqual(record, previous) ||
        Object.values(store.plugins).some(item => item.id === id && item.scope === "managed")) {
      throw new Error(`Installed plugin changed during preparation: ${id}. Preview and retry.`);
    }
  }

  async function commit(publish?: PublishPluginInstall): Promise<InstallLocalNativePluginResult> {
    assertCurrent(await readInstalledPluginStore(storePath));
    let cachePath = sourcePath;
    let candidateDiagnostics: PluginDiagnostic[] | undefined;
    const validateCandidate = async (path: string) => {
      const valid = await validateNativePlugin(path, { allowKernel: !!kernel });
      if (valid.status === "invalid" || !valid.plugin) {
        candidateDiagnostics = valid.diagnostics;
        throw new Error("Plugin failed Native validation during publication");
      }
      if ((kernel && valid.plugin.kernel?.digest !== digest) || valid.plugin.manifest.id !== id || valid.plugin.manifest.version !== plugin.manifest.version ||
          !isDeepStrictEqual(requestedPluginPermissions(valid.plugin.manifest), requested)) {
        throw new Error(`Plugin identity or permissions changed during preparation: ${id}. Preview and retry.`);
      }
    };
    try {
      if (input.link) {
        await validateCandidate(sourcePath);
        if (await computePluginBehaviorDigest(sourcePath) !== digest)
          throw new Error(`Linked plugin source changed during preparation: ${id}. Preview and retry.`);
      } else {
        cachePath = await materializePluginCache(
          sourcePath,
          input.cacheDir ?? getPluginCacheDir(),
          id,
          plugin.manifest.version,
          digest,
          validateCandidate,
        );
      }
    } catch (error) {
      if (candidateDiagnostics)
        return { status: "invalid", diagnostics: candidateDiagnostics };
      throw error;
    }

    const now = new Date().toISOString();
    const record: InstalledPluginRecord = {
      ...(input.provenance
        ? { provenance: structuredClone(input.provenance) }
        : {}),
      id: plugin.manifest.id,
      scope: input.scope,
      enabled: true,
      currentVersion: plugin.manifest.version,
      cachePath,
      ...(!input.link ? { behaviorDigest: digest } : {}),
      ...(input.link ? { linkedSourcePath: sourcePath } : {}),
      ...(source ? { kernel: { source, installation: sameSource && previous?.kernel ? previous.kernel.installation : randomUUID() } } : {}),
      requestedPermissions: requested,
      approvedPermissions: approved,
      installedAt: now,
      updatedAt: now,
    };
    const save = () => updateInstalledPluginStore(
      storePath,
      async (store) => {
        assertCurrent(store);
        await input.validateBeforeCommit?.(previous);
        store.plugins[key] = previous
          ? {
              ...record,
              enabled: previous.enabled,
              installedAt: previous.installedAt,
            }
          : record;
        if (input.operation) {
          store.installOperations ??= {};
          store.installOperations[input.operation.operationId] = {
            ...input.operation,
            status: "installed",
            updatedAt: now,
          };
          prunePluginInstallOperations(store);
        }
      },
    );
    const updatedStore = publish && (kernel || previous?.kernel)
      ? await publish(previous, save, { id, action: "install", verifyCurrent: async () => assertCurrent(await readInstalledPluginStore(storePath)),
          ...(kernel && source ? { candidate: { pkg: kernel, source } } : {}) })
      : await save();
    return {
      status: "installed",
      record: updatedStore.plugins[key]!,
      diagnostics: [],
    };
  }
}
