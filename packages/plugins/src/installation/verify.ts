import { isOptionalPluginPermission } from "@vykor/plugin-contracts/desktop";
import type { PluginDiagnostic } from "../shared/diagnostics.js";
import type {
  ValidatedNativePlugin,

} from "../shared/types.js";
import { validateNativePlugin } from "../manifest/validate.js";
import { isDesktopOnlyPlugin, loadNativePlugin } from "../loading/load-native-plugin.js";
import {
  assertRegularPluginCacheSnapshot,
  computePluginBehaviorDigest,
} from "./cache.js";
import type { PluginManifest } from "../manifest/schema.js";
import { requestedPluginPermissions, resolvePluginPermissionApproval } from "./installer.js";
import type { InstalledPluginRecord } from "./store.js";

export type InstalledNativePluginVerification =
  | {
      status: "valid";
      plugin: ValidatedNativePlugin;
      /** Already checked against the installed digest for a copied user package. */
      packageDigest?: string;
      diagnostics: PluginDiagnostic[];
    }
  | InvalidInstallation;

interface InvalidInstallation {
  status: "invalid";
  rootManifest?: PluginManifest;
  requestedPermissions?: string[];
  diagnostics: PluginDiagnostic[];
}

function samePermissions(
  left: readonly string[],
  right: readonly string[],
): boolean {
  const normalizedLeft = [...new Set(left)].sort();
  const normalizedRight = [...new Set(right)].sort();
  return (
    normalizedLeft.length === normalizedRight.length &&
    normalizedLeft.every(
      (permission, index) => permission === normalizedRight[index],
    )
  );
}

function invalid(
  record: InstalledPluginRecord,
  rootManifest: PluginManifest | undefined,
  code: string,
  message: string,
): InvalidInstallation {
  return {
    status: "invalid",
    ...(rootManifest ? { rootManifest } : {}),
    diagnostics: [
      {
        severity: "error",
        phase: "activate",
        code,
        message,
        pluginId: record.id,
      },
    ],
  };
}

async function verifyInstalledPackage(
  record: InstalledPluginRecord,
): Promise<InstalledNativePluginVerification> {
  const copiedUserInstallation =
    record.scope === "user" && !record.linkedSourcePath;
  if (copiedUserInstallation) {
    if (!record.behaviorDigest) {
      return invalid(
        record,
        undefined,
        "plugin_content_digest_missing",
        "copied plugin installation has no trusted content digest; reinstall the plugin",
      );
    }
    try {
      await assertRegularPluginCacheSnapshot(record.cachePath);
    } catch {
      return invalid(
        record,
        undefined,
        "plugin_cache_snapshot_invalid",
        "copied plugin cache snapshot is not a regular directory; reinstall the plugin",
      );
    }
  }

  const validation = await validateNativePlugin(record.cachePath);
  if (validation.status !== "valid" || !validation.plugin)
    return {
      status: "invalid",
      diagnostics: validation.diagnostics,
      ...(validation.rootManifest
        ? { rootManifest: validation.rootManifest }
        : {}),
    };
  const plugin = validation.plugin;
  const manifest = plugin.manifest;
  if (manifest.id !== record.id || manifest.version !== record.currentVersion) {
    return invalid(
      record,
      manifest,
      "plugin_installation_identity_mismatch",
      `actual plugin identity ${manifest.id}@${manifest.version} differs from installed identity ${record.id}@${record.currentVersion}; reinstall the plugin`,
    );
  }
  const actualPermissions = requestedPluginPermissions(manifest);
  if (!samePermissions(actualPermissions, record.requestedPermissions)) {
    return { ...invalid(
      record,
      manifest,
      "plugin_installation_permissions_mismatch",
      `actual plugin permissions [${actualPermissions.join(", ")}] differ from the installed permission request [${record.requestedPermissions.join(", ")}]; reinstall the plugin`,
    ), requestedPermissions: actualPermissions };
  }
  let packageDigest: string | undefined;
  if (copiedUserInstallation) {
    try {
      packageDigest = await computePluginBehaviorDigest(record.cachePath);
      if (packageDigest !== record.behaviorDigest) {
        return invalid(
          record,
          manifest,
          "plugin_content_digest_mismatch",
          "cached plugin content does not match the installed digest; reinstall the plugin",
        );
      }
    } catch (error) {
      return invalid(
        record,
        manifest,
        "plugin_content_digest_verification_failed",
        `could not verify cached plugin content: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return {
    status: "valid",
    plugin,
    packageDigest,
    diagnostics: validation.diagnostics,
  };
}

/** Returns the current package identity for static resources, independently of tool approvals. */
export async function verifyInstalledPluginSnapshot(
  record: InstalledPluginRecord,
  expectedDigest = record.behaviorDigest,
) {
  const verified = await verifyInstalledPackage(record);
  if (verified.status === "invalid") return verified;
  const packageDigest =
    verified.packageDigest ?? await computePluginBehaviorDigest(verified.plugin.root);
  if (expectedDigest !== undefined && expectedDigest !== packageDigest) {
    return invalid(
      record,
      verified.plugin.manifest,
      "plugin_content_digest_mismatch",
      "plugin content does not match the expected digest",
    );
  }
  return { ...verified, packageDigest };
}

export async function isVerifiedDesktopOnlyInstallation(record: InstalledPluginRecord): Promise<boolean> {
  if (record.scope !== "user" || record.linkedSourcePath || !record.behaviorDigest) return false;
  const verified = await verifyInstalledPluginSnapshot(record);
  return verified.status === "valid" && verified.plugin.manifest.views !== undefined &&
    isDesktopOnlyPlugin(await loadNativePlugin(verified.plugin));
}

/** Native activation also requires every mandatory permission declared by this package. */
export async function verifyInstalledKernelPlugin(record: InstalledPluginRecord) {
  if (!record.kernel?.source || !record.kernel.installation || record.scope !== "user" || !record.behaviorDigest ||
      record.linkedSourcePath || record.provenance) return;
  const result = await validateNativePlugin(record.cachePath, { allowKernel: true });
  const plugin = result.plugin?.kernel;
  if (!plugin || plugin.digest !== record.behaviorDigest) return;
  const permissions = requestedPluginPermissions(plugin.manifest);
  if (plugin.manifest.id !== record.id || plugin.manifest.version !== record.currentVersion ||
      !samePermissions(permissions, record.requestedPermissions) ||
      resolvePluginPermissionApproval(permissions, record.approvedPermissions).missing.length) return;
  return plugin;
}

export async function verifyInstalledNativePlugin(
  record: InstalledPluginRecord,
): Promise<InstalledNativePluginVerification> {
  const verified = await verifyInstalledPackage(record);
  if (verified.status === "invalid") return verified;
  const missingPermissions = record.requestedPermissions.filter(
    (permission) =>
      !isOptionalPluginPermission(permission) &&
      !record.approvedPermissions.includes(permission),
  );
  if (missingPermissions.length > 0) {
    return invalid(
      record,
      verified.plugin.manifest,
      "plugin_permissions_not_approved",
      `missing approved plugin permissions [${missingPermissions.join(", ")}]; approve the permissions or reinstall the plugin before it can run`,
    );
  }
  return verified;
}
