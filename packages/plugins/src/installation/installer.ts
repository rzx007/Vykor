import { isOptionalDesktopPermission } from "@vykor/plugin-contracts/desktop";
import {
  getInstalledPluginStorePath,
  getPluginCacheDir,
} from "@vykor/host-config";
import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { validateNativePlugin } from "../manifest/validate.js";
import type { PluginDiagnostic } from "../shared/diagnostics.js";
import type { VykorPluginManifestV1 } from "../shared/types.js";
import type { LoadedDesktopContributions } from "../components/desktop.js";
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

export function requestedPluginPermissions(
  manifest: VykorPluginManifestV1,
  desktop?: LoadedDesktopContributions,
): string[] {
  const result = new Set<string>();
  const hasApps = desktop?.contributions.some(entry => entry.mcpApp) ?? false;
  if (manifest.components.desktop && (!hasApps || desktop?.settings?.length || desktop?.contributions.some(entry => !entry.mcpApp))) {
    result.add("desktop:render");
  }
  for (const [category, permissions] of Object.entries(
    manifest.permissions ?? {},
  )) {
    for (const permission of permissions ?? [])
      result.add(`${category}:${permission}`);
  }
  for (const tool of manifest.components.tools ?? []) {
    if (typeof tool !== "string")
      for (const permission of tool.permissions ?? [])
        result.add(`tool:${permission}`);
  }
  if (hasApps) {
    result.add("ui:render");
    result.add("ui:invoke-own-tools");
  }
  return [...result].sort();
}

export type PluginInstallCommitCheck = (
  previous: InstalledPluginRecord | undefined,
) => Promise<void>;

export type PreparePluginPublication = (
  previous: InstalledPluginRecord | undefined,
  pluginId: string,
  verifyCurrent: () => Promise<void>,
) => Promise<{ release(): void } | undefined>;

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
  origin?: "native" | "converted";
  sourceFormat?: string;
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
  const validation = await validateNativePlugin(sourcePath);
  if (validation.status === "invalid" || !validation.plugin)
    return { status: "invalid", diagnostics: validation.diagnostics };
  const { plugin } = validation;
  const requested = requestedPluginPermissions(plugin.manifest, plugin.desktop);
  const approved = [...new Set(input.approvedPermissions)].sort();
  const unknown = approved.filter(
    (permission) => !requested.includes(permission),
  );
  const missing = requested.filter(
    (permission) =>
      !isOptionalDesktopPermission(permission) &&
      !approved.includes(permission),
  );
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

  const digest = await computePluginBehaviorDigest(sourcePath);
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
  const sameSource =
    previous?.provenance?.sourceId === input.provenance?.sourceId &&
    previous?.provenance?.catalogUrl === input.provenance?.catalogUrl;
  if (
    previous &&
    (previous.provenance || input.provenance) &&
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
    return await withPluginInstallationLock(storePath, commit);
  } finally {
    publication?.release();
  }

  function assertCurrent(store: Awaited<ReturnType<typeof readInstalledPluginStore>>) {
    const record = store.plugins[key];
    checkReusedApproval(record);
    if (!isDeepStrictEqual(record, previous) ||
        Object.values(store.plugins).some(item => item.id === id && item.scope === "managed")) {
      throw new Error(`Installed plugin changed during preparation: ${id}. Preview and retry.`);
    }
  }

  async function commit(): Promise<InstallLocalNativePluginResult> {
    assertCurrent(await readInstalledPluginStore(storePath));
    let cachePath = sourcePath;
    let candidateDiagnostics: PluginDiagnostic[] | undefined;
    const validateCandidate = async (path: string) => {
      const valid = await validateNativePlugin(path);
      if (valid.status === "invalid" || !valid.plugin) {
        candidateDiagnostics = valid.diagnostics;
        throw new Error("Plugin failed Native validation during publication");
      }
      if (valid.plugin.manifest.id !== id || valid.plugin.manifest.version !== plugin.manifest.version ||
          !isDeepStrictEqual(requestedPluginPermissions(valid.plugin.manifest, valid.plugin.desktop), requested)) {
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
    const metadata = plugin.manifest.metadata;
    const manifestOrigin =
      metadata?.origin === "converted" ? "converted" : "native";
    const manifestSourceFormat =
      typeof metadata?.sourceFormat === "string"
        ? metadata.sourceFormat
        : undefined;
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
      origin: input.origin ?? manifestOrigin,
      ...((input.sourceFormat ?? manifestSourceFormat)
        ? { sourceFormat: input.sourceFormat ?? manifestSourceFormat }
        : {}),
      requestedPermissions: requested,
      approvedPermissions: approved,
      installedAt: now,
      updatedAt: now,
    };
    const updatedStore = await updateInstalledPluginStore(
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
    return {
      status: "installed",
      record: updatedStore.plugins[key]!,
      diagnostics: [],
    };
  }
}
