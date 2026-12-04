import { selectPluginInstallationWinners } from "@vykor/agent-runtime";
import { getInstalledPluginStorePath } from "@vykor/host-config";
import type {
  DesktopContributionCatalog,
  DesktopContributionEntry,
  DesktopResourceRequest,
} from "@vykor/plugin-contracts/desktop";
import {
  computePluginBehaviorDigest,
  readDesktopContributionBytes,
  readInstalledPluginStore,
  verifyInstalledPluginSnapshot,
  type InstalledPluginRecord,
  type InstalledPluginStoreV1,
} from "@vykor/plugins";

export function installedWinners(store: InstalledPluginStoreV1) {
  return selectPluginInstallationWinners(
    Object.values(store.plugins).filter((record) => record.enabled),
  );
}

async function loadWinner(record: InstalledPluginRecord) {
  const renderPermissions = ["desktop:render", "ui:render"].filter(permission => record.requestedPermissions.includes(permission));
  if (!renderPermissions.length) return {};
  if (!renderPermissions.some(permission => record.approvedPermissions.includes(permission)))
    return { failure: "plugin_permissions_not_approved" };
  const verification = await verifyInstalledPluginSnapshot(record);
  if (verification.status === "invalid") {
    return {
      failure:
        verification.diagnostics[0]?.code ?? "desktop_installation_invalid",
    };
  }
  const { plugin, packageDigest } = verification;
  if (!plugin.desktop) return {};
  const contributions: DesktopContributionEntry[] = [];
  for (const entry of plugin.desktop.contributions) {
    const renderPermission = entry.mcpApp ? "ui:render" : "desktop:render";
    const approvedCapabilities = entry.requiredCapabilities.filter(
      (cap) =>
        record.requestedPermissions.includes(cap) &&
        record.approvedPermissions.includes(cap),
    );
    if (
      approvedCapabilities.includes(renderPermission) &&
      (!entry.component || approvedCapabilities.includes("desktop:nativeComponent"))
    )
      contributions.push({
        ...entry,
        pluginId: record.id,
        pluginDisplayName: plugin.manifest.displayName ?? plugin.manifest.name,
        scope: record.scope,
        version: record.currentVersion,
        packageDigest,
        approvedCapabilities,
      });
  }
  return {
    plugin,
    packageDigest,
    contributions,
    diagnostics: plugin.desktop.diagnostics,
  };
}

async function assertCurrent(path: string, revision: number): Promise<void> {
  if ((await readInstalledPluginStore(path)).revision !== revision)
    throw new Error("desktop_catalog_changed");
}

export async function desktopCatalog(
  enabled: () => boolean,
): Promise<DesktopContributionCatalog> {
  const path = getInstalledPluginStorePath();
  const store = await readInstalledPluginStore(path);
  if (!enabled())
    return { revision: store.revision, contributions: [], settingsByPlugin: {}, diagnostics: [] };
  const winners = installedWinners(store);
  const catalog: DesktopContributionCatalog = {
    revision: store.revision,
    contributions: [],
    settingsByPlugin: Object.create(null),
    diagnostics: winners.diagnostics.map((issue) => ({
      pluginId: issue.pluginId!,
      code: issue.code,
      message: "Ambiguous installed plugin identity.",
    })),
  };
  for (const record of winners.winners) {
    const verified = await loadWinner(record).catch(
      () => ({ failure: "desktop_snapshot_unavailable" }) as const,
    );
    if ("failure" in verified && verified.failure) {
      catalog.diagnostics.push({
        pluginId: record.id,
        code: verified.failure,
        message: "Desktop installation could not be verified.",
      });
    } else if ("contributions" in verified && verified.contributions) {
      catalog.contributions.push(...verified.contributions);
      if (verified.contributions.length && verified.plugin.desktop?.settings?.length
        && record.requestedPermissions.includes("desktop:render") && record.approvedPermissions.includes("desktop:render"))
        catalog.settingsByPlugin[record.id] = verified.plugin.desktop.settings;
      catalog.diagnostics.push(...verified.diagnostics);
    }
  }
  await assertCurrent(path, store.revision);
  if (!enabled())
    return { revision: store.revision, contributions: [], settingsByPlugin: {}, diagnostics: [] };
  return catalog;
}

export async function desktopResource(
  input: DesktopResourceRequest & { revision?: number },
  enabled: () => boolean,
) {
  if (!enabled()) throw new Error("desktop_resource_unavailable");
  const path = getInstalledPluginStorePath();
  const store = await readInstalledPluginStore(path);
  if (input.revision !== undefined && input.revision !== store.revision)
    throw new Error("desktop_catalog_changed");
  const record = installedWinners(store).winners.find(
    (r) => r.id === input.pluginId && r.scope === input.scope,
  );
  if (!record) throw new Error("desktop_resource_unavailable");
  const verified = await loadWinner(record);
  if (
    verified.packageDigest !== input.expectedPackageDigest ||
    !verified.plugin?.desktop ||
    !verified.contributions?.some((entry) =>
      !entry.mcpApp && [entry.image, entry.cover, entry.html, entry.component].some(
        (resource) => resource?.resourceId === input.resourceId,
      ),
    )
  ) {
    throw new Error("desktop_resource_unavailable");
  }
  const file = verified.plugin.desktop.resources.get(input.resourceId);
  if (!file) throw new Error("desktop_resource_unavailable");
  const bytes = await readDesktopContributionBytes(verified.plugin.root, file);
  if (
    (await computePluginBehaviorDigest(verified.plugin.root)) !==
    input.expectedPackageDigest
  ) {
    throw new Error("desktop_package_changed");
  }
  await assertCurrent(path, store.revision);
  if (!enabled()) throw new Error("desktop_resource_unavailable");
  return { ...file.descriptor, bytesBase64: bytes.toString("base64") };
}
