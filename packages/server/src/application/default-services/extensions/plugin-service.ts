import { isOptionalPluginPermission } from "@vykor/plugin-contracts/desktop";
import { isDeepStrictEqual } from "node:util";
import { getInstalledPluginStorePath } from "@vykor/host-config";
import { getNativeToolRuntimeSnapshot } from "@vykor/agent-runtime";
import {
  installLocalNativePlugin, computePluginBehaviorDigest, kernelSource, verifyInstalledKernelPlugin,
  loadNativePlugin,
  readInstalledPluginStore,
  requestedPluginPermissions,
  updateInstalledPluginStore,
  validateNativePlugin,
  verifyInstalledNativePlugin,
  type InstalledPluginRecord,
  type InstalledPluginStoreV1,
  type PreparePluginPublication,
} from "@vykor/plugins";
import {
  resolveGitPluginSource,
  resolveLocalPluginArchive,
  type ResolvedGitPluginSource,
  type ResolvedLocalPluginArchive,
} from "@vykor/plugin-sources";
import type {
  PluginArchiveError,
  PluginArchivePreview,
  PluginGitPreview,
  PluginInfo,
  PluginService,
} from "../../settings-api.js";
import type { DaemonSettingsRef } from "../shared.js";
import { PluginInUseError } from "../../plugins/plugin-publication.js";
import { createMarketplaceService } from "./marketplace-service.js";
import { desktopCatalog, desktopResource, installedWinners } from "./desktop-contributions.js";

type RuntimeDiagnostic = PluginInfo["diagnostics"][number];
type RuntimeToolStatus = NonNullable<PluginInfo["toolRuntime"]>;
type RuntimeStatus = PluginInfo["runtimeStatus"];

function pluginPresentation(
  manifest: import("@vykor/plugins").PluginManifest,
): NonNullable<PluginInfo["presentation"]> {
  const result: NonNullable<PluginInfo["presentation"]> = {};
  for (const key of [
    "icon",
    "description",
    "introduction",
    "prompts",
    "author",
    "homepage",
    "repository",
    "license",
    "keywords",
  ] as const) {
    if (manifest[key] !== undefined)
      Object.assign(result, { [key]: manifest[key] });
  }
  return result;
}

export class PluginArchiveFailure extends Error {
  constructor(readonly body: PluginArchiveError) {
    super(body.message);
    this.name = "PluginArchiveFailure";
  }
}

function archiveFailure(
  code: string,
  message: string,
  diagnostics?: PluginArchiveError["diagnostics"],
): PluginArchiveFailure {
  return new PluginArchiveFailure({
    code,
    message,
    ...(diagnostics?.length ? { diagnostics } : {}),
  });
}

function archiveDiagnostic(
  code: string,
  message: string,
): NonNullable<PluginArchiveError["diagnostics"]>[number] {
  return { severity: "error", phase: "install", code, message };
}

function findUserPluginRecord(
  store: InstalledPluginStoreV1,
  pluginId: string,
): InstalledPluginRecord | undefined {
  return Object.values(store.plugins).find(
    (record) => record.scope === "user" && record.id === pluginId,
  );
}

async function changeUserInstallation(
  id: string,
  beforePublish: PreparePluginPublication | undefined,
  action: "uninstall" | "enable" | "disable",
  update: (records: InstalledPluginStoreV1["plugins"], key: string) => void,
): Promise<void> {
  const storePath = getInstalledPluginStorePath();
  const find = (store: InstalledPluginStoreV1) => {
    const entries = Object.entries(store.plugins).filter(([, record]) => record.id === id);
    if (entries.some(([, record]) => record.scope === "managed"))
      throw new Error(`Managed plugin cannot be modified: ${id}`);
    if (!entries[0]) throw new Error(`Plugin not found for user: ${id}`);
    return entries[0];
  };
  const previous = find(await readInstalledPluginStore(storePath));
  const assertCurrent = (store: InstalledPluginStoreV1) => {
    if (!isDeepStrictEqual(find(store), previous))
      throw new Error(`Installed plugin changed during preparation: ${id}. Retry the change.`);
  };
  const verifyCurrent = async () => assertCurrent(await readInstalledPluginStore(storePath));
  const publication = await beforePublish?.(previous[1], id, verifyCurrent);
  try {
    const save = () => updateInstalledPluginStore(storePath, store => {
      assertCurrent(store);
      update(store.plugins, previous[0]);
    });
    if (previous[1].kernel && publication?.publishInstallation) {
      await publication.publishInstallation(previous[1], save, { id, action, verifyCurrent });
    } else await save();
  } finally {
    publication?.release?.();
  }
}

function permissionsCovered(requested: string[], approved: string[]): boolean {
  const approvedSet = new Set(approved);
  return requested.every((permission) => approvedSet.has(permission));
}

function pluginInventory(
  manifest: import("@vykor/plugins").PluginManifest,
  loaded?: Awaited<ReturnType<typeof loadNativePlugin>>,
): Record<string, number> {
  const inventory: Record<string, number> = {};
  for (const [kind, values] of Object.entries(manifest.components)) {
    inventory[kind] = values.length;
  }
  if (manifest.service) inventory.service = 1;
  if (manifest.views) inventory.desktop = loaded?.components.desktop?.value?.contributions.filter(entry => !entry.mcpApp).length ?? Object.keys(manifest.views).length;
  const appCount = loaded?.components.apps?.value?.length;
  if (appCount) inventory.apps = appCount;
  return inventory;
}

async function inspectArchive(
  resolved: ResolvedLocalPluginArchive,
): Promise<PluginArchivePreview> {
  const candidate = await inspectCandidate(resolved.candidateRoot);
  return {
    archiveDigest: resolved.archiveDigest,
    ...candidate,
  };
}

async function inspectGitSource(
  resolved: ResolvedGitPluginSource,
): Promise<PluginGitPreview> {
  const candidate = await inspectCandidate(resolved.candidateRoot);
  return {
    sourceDigest: resolved.sourceDigest,
    url: resolved.url,
    ...(resolved.ref ? { ref: resolved.ref } : {}),
    commit: resolved.commit,
    ...candidate,
  };
}

async function inspectCandidate(
  candidateRoot: string,
): Promise<Omit<PluginArchivePreview, "archiveDigest">> {
  const validation = await validateNativePlugin(candidateRoot);
  if (validation.status !== "valid" || !validation.plugin) {
    throw archiveFailure(
      "plugin_archive_invalid",
      "The plugin archive failed Native validation.",
      validation.diagnostics,
    );
  }
  const loaded = await loadNativePlugin(validation.plugin);
  const diagnostics = [...validation.diagnostics, ...loaded.diagnostics];
  if (diagnostics.some((diagnostic) => diagnostic.severity === "error")) {
    throw archiveFailure(
      "plugin_archive_invalid",
      "The plugin archive has invalid components.",
      diagnostics,
    );
  }
  const inventory = pluginInventory(validation.plugin.manifest, loaded);
  const requestedPermissions = requestedPluginPermissions(
    validation.plugin.manifest,
  );
  const store = await readInstalledPluginStore(getInstalledPluginStorePath());
  const previous = findUserPluginRecord(store, validation.plugin.manifest.id);
  return {
    identity: {
      id: validation.plugin.manifest.id,
      name: validation.plugin.manifest.name,
      version: validation.plugin.manifest.version,
    },
    requestedPermissions,
    approvalRequired:
      requestedPermissions.some(isOptionalPluginPermission) ||
      (requestedPermissions.length > 0 &&
        !permissionsCovered(
          requestedPermissions,
          previous?.approvedPermissions ?? [],
        )),
    ...(previous?.provenance ? { replacementRequired: true } : {}),
    inventory,
    diagnostics,
  };
}

async function withArchive<T>(
  archivePath: string,
  operation: (resolved: ResolvedLocalPluginArchive) => Promise<T>,
): Promise<T> {
  let resolved: ResolvedLocalPluginArchive | undefined;
  try {
    resolved = await resolveLocalPluginArchive(archivePath);
    return await operation(resolved);
  } catch (error) {
    if (error instanceof PluginArchiveFailure || error instanceof PluginInUseError) throw error;
    throw archiveFailure(
      "plugin_archive_invalid",
      "The plugin archive could not be read.",
      [
        archiveDiagnostic(
          "plugin_archive_resolution_failed",
          error instanceof Error ? error.message : String(error),
        ),
      ],
    );
  } finally {
    await resolved?.cleanup();
  }
}

async function withGitSource<T>(
  input: { url: string; ref?: string },
  operation: (resolved: ResolvedGitPluginSource) => Promise<T>,
): Promise<T> {
  let resolved: ResolvedGitPluginSource | undefined;
  try {
    resolved = await resolveGitPluginSource(input);
    return await operation(resolved);
  } catch (error) {
    if (error instanceof PluginArchiveFailure || error instanceof PluginInUseError) throw error;
    throw archiveFailure(
      "plugin_git_invalid",
      "The plugin Git source could not be read.",
      [
        archiveDiagnostic(
          "plugin_git_resolution_failed",
          error instanceof Error ? error.message : String(error),
        ),
      ],
    );
  } finally {
    await resolved?.cleanup();
  }
}

function assertPermissionSet(
  requested: string[],
  approvedPermissions: string[],
): void {
  const approved = [...new Set(approvedPermissions)].sort();
  const missing = requested.filter(
    (permission) =>
      !isOptionalPluginPermission(permission) &&
      !approved.includes(permission),
  );
  const unknown = approved.filter(
    (permission) => !requested.includes(permission),
  );
  if (missing.length || unknown.length) {
    throw archiveFailure(
      "plugin_archive_permissions_not_approved",
      "Approve the required permissions and only select requested optional permissions.",
      [
        {
          severity: "error",
          phase: "install",
          code: "plugin_permissions_not_approved",
          message: `Permission approval mismatch; missing=[${missing.join(", ")}], unknown=[${unknown.join(", ")}]`,
        },
      ],
    );
  }
}

function diagnosticRuntimeStatus(
  diagnostic: RuntimeDiagnostic,
): RuntimeStatus | undefined {
  switch (diagnostic.code) {
    case "plugin_ui_retired":
      return {
        state: "failed",
        code: diagnostic.code,
        message: "加载失败：此插件使用了已停用的界面声明。请安装作者提供的新版。",
        action: "reimport",
      };
    case "plugin_content_digest_missing":
    case "plugin_cache_snapshot_invalid":
    case "plugin_cache_missing":
    case "native_manifest_missing":
      return {
        state: "failed",
        code: "snapshot_missing",
        message: "加载失败：插件文件不完整，请重新导入插件包。",
        action: "reimport",
      };
    case "plugin_content_digest_mismatch":
    case "plugin_content_digest_verification_failed":
    case "plugin_cache_not_regular_directory":
      return {
        state: "failed",
        code: "snapshot_tampered",
        message: "加载失败：插件文件与安装记录不一致，请重新导入插件包。",
        action: "reimport",
      };
    case "plugin_installation_identity_mismatch":
    case "plugin_identity_mismatch":
      return {
        state: "failed",
        code: "manifest_mismatch",
        message: "加载失败：插件身份与安装记录不一致，请重新导入插件包。",
        action: "reimport",
      };
    case "plugin_permissions_missing":
    case "plugin_permissions_changed":
    case "plugin_installation_permissions_mismatch":
    case "plugin_permissions_not_approved":
      return {
        state: "failed",
        code: "permission_missing",
        message: "加载失败：插件请求了新的权限，请重新导入并确认。",
        action: "approve",
      };
    case "tool_register_failed":
    case "tool_host_spawn_failed":
    case "tool_host_crashed":
    case "tool_host_unavailable":
    case "tool_host_unresponsive":
      return {
        state: "failed",
        code: "tool_host_failed",
        message: "加载失败：插件工具进程启动失败，可以先禁用该插件。",
        action: "disable",
      };
    default:
      break;
  }

  if (
    diagnostic.severity === "warning" &&
    ((diagnostic.code.startsWith("native_") &&
      diagnostic.code.endsWith("_not_supported")) ||
      diagnostic.code === "native_tool_runtime_unsupported")
  ) {
    return {
      state: "degraded",
      code: "component_unsupported",
      message: "部分能力不可用：当前版本暂不支持该组件。",
      action: "details",
    };
  }

  if (
    diagnostic.code.startsWith("native_") ||
    diagnostic.code.startsWith("component_")
  ) {
    return {
      state: "failed",
      code: "component_invalid",
      message: "加载失败：插件声明无效，请修正后重新导入插件包。",
      action: "reimport",
    };
  }

  return undefined;
}

function runtimeStatusForPlugin(input: {
  service?: ReturnType<import("../../plugin-kernel/catalog.js").DaemonPluginKernel["installationState"]>;
  desktop?: { enabled: boolean; winner: boolean };
  enabled: boolean;
  installation: PluginInfo["installation"];
  diagnostics: PluginInfo["diagnostics"];
  toolRuntime?: RuntimeToolStatus;
}): RuntimeStatus {
  if (!input.enabled) {
    return { state: "disabled", message: "插件已停用。", action: "enable" };
  }

  const firstError = input.diagnostics.find(
    (diagnostic) => diagnostic.severity === "error",
  );
  if (firstError) {
    return (
      diagnosticRuntimeStatus(firstError) ?? {
        state: "failed",
        code: "runtime_failed",
        message: "加载失败：插件运行状态异常，请查看详情。",
        action: "disable",
      }
    );
  }

  if (input.installation !== "installed") {
    return {
      state: "failed",
      code: "runtime_failed",
      message: "加载失败：插件运行状态异常，请查看详情。",
      action: "disable",
    };
  }

  if (input.toolRuntime?.state === "error") {
    return {
      state: "failed",
      code: "tool_host_failed",
      message: "加载失败：插件工具进程启动失败，可以先禁用该插件。",
      action: "disable",
    };
  }

  if (input.toolRuntime?.state === "degraded") {
    return {
      state: "degraded",
      code: "tool_host_degraded",
      message: "部分能力不可用：插件工具进程状态异常，请查看详情。",
      action: "details",
    };
  }

  const firstWarning = input.diagnostics.find(
    (diagnostic) => diagnostic.severity === "warning",
  );
  if (firstWarning) {
    return (
      diagnosticRuntimeStatus(firstWarning) ?? {
        state: "degraded",
        code: "runtime_degraded",
        message: "部分能力不可用，请查看详情。",
        action: "details",
      }
    );
  }

  if (
    input.toolRuntime &&
    input.toolRuntime.state === "active" &&
    input.toolRuntime.hostCount > 0
  ) {
    return { state: "loaded", message: "插件已加载。", action: "none" };
  }

  if (input.service === "unavailable") {
    return { state: "degraded", code: "runtime_degraded", message: "插件服务暂不可用，请检查宿主设置和授权。", action: "details" };
  }
  if (input.service === "registered" || input.service === "running") {
    return { state: "loaded", message: input.service === "running" ? "插件后台正在运行。" : "后台服务已注册，按需启动。", action: "none" };
  }
  if (input.desktop) {
    if (!input.desktop.enabled) {
      return { state: "degraded", code: "desktop_disabled", message: "桌面插件界面已全局关闭。", action: "details" };
    }
    if (!input.desktop.winner) {
      return { state: "degraded", code: "desktop_shadowed", message: "此安装的桌面入口由同名托管插件提供。", action: "details" };
    }
    return { state: "loaded", message: "已启用，可在插件详情查看使用入口。", action: "none" };
  }

  return {
    state: "pending_reload",
    message: "已启用，下一次对话生效。",
    action: "reload",
  };
}

export function createDefaultPluginService(
  ref: DaemonSettingsRef,
  options: { hostVersion?: string; pageBridge?: () => boolean } = {},
): PluginService {
  const desktopEnabled = () =>
    ref.current.plugins?.enabled !== false &&
    ref.current.plugins?.uiEnabled !== false;
  return {
    marketplace: createMarketplaceService(options),
    desktopCatalog: pageAI => desktopCatalog(desktopEnabled, options.pageBridge, pageAI),
    desktopResource: (input) => desktopResource(input, desktopEnabled, options.pageBridge),
    async list({ installationState }) {
      const store = await readInstalledPluginStore(
        getInstalledPluginStorePath(),
      );
      const plugins: PluginInfo[] = [];
      const warnings: string[] = [];
      const winners = new Set(installedWinners(store).winners);
      for (const record of Object.values(store.plugins)) {
        const kernel = record.kernel && await verifyInstalledKernelPlugin(record);
        const verification = kernel ? undefined : await verifyInstalledNativePlugin(record);
        const manifest = kernel?.manifest ?? (verification?.status === "valid"
          ? verification.plugin.manifest : verification?.rootManifest);
        const loaded = verification?.status === "valid" ? await loadNativePlugin(verification.plugin) : undefined;
        const liveTools = getNativeToolRuntimeSnapshot(verification?.status === "valid" ? verification.plugin.root : record.cachePath);
        const diagnostics = [...(verification?.diagnostics ?? []), ...(loaded?.diagnostics ?? [])];
        const installation = kernel || verification?.status === "valid" ? "installed" : "invalid";
        const toolRuntime = manifest?.components.tools
          ? ({
              state: !record.enabled
                ? ("inactive" as const)
                : liveTools.hostCount > 0
                  ? liveTools.state
                  : ("reload-required" as const),
              declaredEntries: manifest.components.tools.length,
              activatableEntries: loaded?.components.tools?.value?.length ?? 0,
              hostCount: liveTools.hostCount,
              registeredToolCount: liveTools.registeredToolCount,
              ...(liveTools.lastStartedAt
                ? { lastStartedAt: liveTools.lastStartedAt }
                : {}),
              ...(liveTools.lastError
                ? { lastError: liveTools.lastError }
                : {}),
            } satisfies RuntimeToolStatus)
          : undefined;
        const inventory = manifest ? pluginInventory(manifest, loaded) : {};
        const requested = verification?.status === "valid"
          ? requestedPluginPermissions(verification.plugin.manifest)
          : (verification?.requestedPermissions ?? record.requestedPermissions);
        const desktopOnly =
          (loaded?.components.desktop?.status === "loaded" || !!kernel?.desktop) &&
          (inventory.desktop ?? 0) > 0 &&
          Object.entries(inventory).every(([kind, count]) => kind === "desktop" || !count);
        const desktop = desktopOnly ? { enabled: desktopEnabled(), winner: winners.has(record) } : undefined;
        const runtimeStatus = runtimeStatusForPlugin({
          ...(desktop && { desktop }),
          service: kernel && installationState?.(record),
          enabled: record.enabled,
          installation,
          diagnostics,
          ...(toolRuntime && { toolRuntime }),
        });
        let activation: PluginInfo["activation"] = "inactive";
        if (record.enabled && installation === "installed") {
          if (!desktop && !kernel) activation = "reload-required";
          else if (runtimeStatus.state === "loaded") activation = "active";
          else if (desktop?.enabled && desktop.winner && runtimeStatus.state === "degraded") activation = "partial";
        }
        plugins.push({
          identity: {
            id: record.id,
            name: manifest?.name ?? record.id,
            version: manifest?.version ?? record.currentVersion,
          },
          ...(manifest ? { presentation: pluginPresentation(manifest) } : {}),
          ...(record.provenance ? { provenance: record.provenance } : {}),
          scope: record.scope,
          enabled: record.enabled,
          installation,
          activation,
          ...(toolRuntime ? { toolRuntime } : {}),
          runtimeStatus,
          inventory,
          permissions: {
            requested,
            approved: record.approvedPermissions,
            missing: requested.filter(
              (item) =>
                !isOptionalPluginPermission(item) &&
                !record.approvedPermissions.includes(item),
            ),
          },
          diagnostics,
        });
      }
      return { plugins, warnings };
    },
    async setEnabled({ id, enabled, beforePublish }) {
      await changeUserInstallation(id, beforePublish, enabled ? "enable" : "disable", (records, key) => {
        records[key]!.enabled = enabled;
        records[key]!.updatedAt = new Date().toISOString();
      });
      return { message: `${enabled ? "Enabled" : "Disabled"} plugin '${id}'.` };
    },
    async previewLocal({ sourcePath }) {
      const validation = await validateNativePlugin(sourcePath, { allowKernel: true });
      if (validation.status === "invalid") {
        throw new Error(validation.diagnostics.map(item => item.message).join("; "));
      }
      if (!validation.plugin) throw new Error("Missing validated plugin");
      const { id, name, version } = validation.plugin.manifest;
      const source = validation.plugin.kernel ? kernelSource(validation.plugin.root) : undefined;
      const store = await readInstalledPluginStore(getInstalledPluginStorePath());
      if (Object.values(store.plugins).some(record => record.scope === "managed" && record.id === id)) {
        throw new Error(`Managed plugin cannot be replaced: ${id}`);
      }
      const previous = findUserPluginRecord(store, id);
      return {
        identity: { id, name, version },
        sourceDigest: validation.plugin.kernel?.digest ?? await computePluginBehaviorDigest(validation.plugin.root),
        requestedPermissions: requestedPluginPermissions(validation.plugin.manifest),
        ...(previous && (previous.provenance || previous.kernel?.source !== source) ? { replacementRequired: true } : {}),
      };
    },
    async installLocal(input) {
      const result = await installLocalNativePlugin({ ...input, allowKernel: true });
      if (result.status !== "installed")
        throw new Error(
          result.diagnostics.map((item) => item.message).join("; "),
        );
      return { message: `Installed plugin '${result.record.id}'.` };
    },
    async previewArchive({ archivePath }) {
      return await withArchive(archivePath, inspectArchive);
    },
    async installArchive({
      archivePath,
      expectedArchiveDigest,
      approvedPermissions,
      cwd,
      allowSourceChange,
      beforePublish,
      validateBeforeCommit,
    }) {
      return await withArchive(archivePath, async (resolved) => {
        const preview = await inspectArchive(resolved);
        if (preview.archiveDigest !== expectedArchiveDigest) {
          throw archiveFailure(
            "plugin_archive_changed",
            "The plugin archive changed after preview. Select it again.",
          );
        }
        const store = await readInstalledPluginStore(
          getInstalledPluginStorePath(),
        );
        if (
          Object.values(store.plugins).some(
            (record) =>
              record.scope === "managed" && record.id === preview.identity.id,
          )
        ) {
          throw archiveFailure(
            "plugin_archive_managed_conflict",
            `Managed plugin cannot be replaced: ${preview.identity.id}`,
          );
        }
        const previous = findUserPluginRecord(store, preview.identity.id);
        const submittedPermissions = [...new Set(approvedPermissions)].sort();
        const reusedApproval =
          submittedPermissions.length === 0 &&
          !preview.approvalRequired &&
          permissionsCovered(
            preview.requestedPermissions,
            previous?.approvedPermissions ?? [],
          );
        const effectiveApprovals = reusedApproval
          ? preview.requestedPermissions
          : submittedPermissions;
        assertPermissionSet(preview.requestedPermissions, effectiveApprovals);
        let result;
        try {
          result = await installLocalNativePlugin({
            cwd,
            sourcePath: resolved.candidateRoot,
            scope: "user",
            approvedPermissions: effectiveApprovals,
            allowSourceChange,
            beforePublish,
            validateBeforeCommit,
            reuseApprovedPermissions:
              reusedApproval && preview.requestedPermissions.length > 0,
          });
        } catch (error) {
          if (error instanceof PluginInUseError) throw error;
          throw archiveFailure(
            "plugin_archive_install_failed",
            "The plugin archive could not be installed.",
            [
              archiveDiagnostic(
                "plugin_archive_install_failed",
                error instanceof Error ? error.message : String(error),
              ),
            ],
          );
        }
        if (result.status !== "installed") {
          throw archiveFailure(
            "plugin_archive_install_failed",
            "The plugin archive could not be installed.",
            result.diagnostics,
          );
        }
        return { message: `Installed plugin '${result.record.id}'.` };
      });
    },
    async previewGit({ url, ref }) {
      return await withGitSource({ url, ref }, inspectGitSource);
    },
    async installGit({
      url,
      ref,
      expectedSourceDigest,
      approvedPermissions,
      cwd,
      allowSourceChange,
      beforePublish,
      validateBeforeCommit,
    }) {
      return await withGitSource({ url, ref }, async (resolved) => {
        const preview = await inspectGitSource(resolved);
        if (preview.sourceDigest !== expectedSourceDigest) {
          throw archiveFailure(
            "plugin_git_changed",
            "The plugin Git source changed after preview. Preview it again.",
          );
        }
        const store = await readInstalledPluginStore(
          getInstalledPluginStorePath(),
        );
        if (
          Object.values(store.plugins).some(
            (record) =>
              record.scope === "managed" && record.id === preview.identity.id,
          )
        ) {
          throw archiveFailure(
            "plugin_git_managed_conflict",
            `Managed plugin cannot be replaced: ${preview.identity.id}`,
          );
        }
        const previous = findUserPluginRecord(store, preview.identity.id);
        const submittedPermissions = [...new Set(approvedPermissions)].sort();
        const reusedApproval =
          submittedPermissions.length === 0 &&
          !preview.approvalRequired &&
          permissionsCovered(
            preview.requestedPermissions,
            previous?.approvedPermissions ?? [],
          );
        const effectiveApprovals = reusedApproval
          ? preview.requestedPermissions
          : submittedPermissions;
        assertPermissionSet(preview.requestedPermissions, effectiveApprovals);
        let result;
        try {
          result = await installLocalNativePlugin({
            cwd,
            sourcePath: resolved.candidateRoot,
            scope: "user",
            approvedPermissions: effectiveApprovals,
            allowSourceChange,
            beforePublish,
            validateBeforeCommit,
            reuseApprovedPermissions:
              reusedApproval && preview.requestedPermissions.length > 0,
          });
        } catch (error) {
          if (error instanceof PluginInUseError) throw error;
          throw archiveFailure(
            "plugin_git_install_failed",
            "The plugin Git source could not be installed.",
            [
              archiveDiagnostic(
                "plugin_git_install_failed",
                error instanceof Error ? error.message : String(error),
              ),
            ],
          );
        }
        if (result.status !== "installed") {
          throw archiveFailure(
            "plugin_git_install_failed",
            "The plugin Git source could not be installed.",
            result.diagnostics,
          );
        }
        return { message: `Installed plugin '${result.record.id}'.` };
      });
    },
    async uninstall({ id, beforePublish }) {
      await changeUserInstallation(id, beforePublish, "uninstall", (records, key) => { delete records[key]; });
      return { message: `Uninstalled plugin '${id}' (plugin data retained).` };
    },
  };
}
