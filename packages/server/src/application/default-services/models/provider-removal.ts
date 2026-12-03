import { isDeepStrictEqual } from "node:util";
import { findByName, resolveProviderScopedBaseUrl } from "@vykor/api";
import { CredentialConflictError, CredentialStorage } from "@vykor/auth";
import { loadSettings, saveSettings, withSettingsFileLock, type Settings } from "@vykor/host-config";
import { ApplicationError } from "../../../shared/application-error.js";
import type { ModelService, RemoveProviderConnectionInput } from "../../settings-api.js";
import { projectDefaultModel, readDefaultModelSettings } from "../configuration/default-model-selection.js";
import { readCurrentSettings, sanitizeSettings, type DaemonSettingsRef } from "../shared.js";

export async function removeProviderConnection(options: {
  ref: DaemonSettingsRef;
  storage: CredentialStorage;
  invalidateConnection: (provider: string) => void;
  id: string;
  input: RemoveProviderConnectionInput;
  catalog: ModelService;
  bootId: string;
  closeRuntimes: () => Promise<void>;
}): Promise<string> {
  const { ref, storage, invalidateConnection, input, catalog, bootId, closeRuntimes } = options;
  const id = options.id.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(id)) throw new ApplicationError(400, "供应商 ID 无效。");

  const credentialRevision = await storage.revision();
  const durable = await loadSettings(undefined, { includeEnvironment: false });
  const current = await readCurrentSettings(ref);
  const models = (await catalog.list()).flatMap((group) => group.models);
  const snapshot = projectDefaultModel(readDefaultModelSettings(current), models, bootId, credentialRevision, sanitizeSettings(current).customProviders);
  const changed = () => new ApplicationError(409, "供应商或默认模型设置已变化，请重新读取后再操作。");
  if (input.expectedRevision !== snapshot.revision) throw changed();

  const target = current.customProviders?.find((provider) => provider.id === id);
  if (input.kind === "remove") {
    if (!target) throw new ApplicationError(404, `自定义供应商 “${id}” 不存在。`);
    if (target.source === "models.dev") throw new ApplicationError(400, "请使用断开操作移除目录供应商。");
  } else if (target) {
    if (target.source !== "models.dev") throw new ApplicationError(400, "请使用删除操作移除自定义供应商。");
  } else {
    const spec = findByName(id);
    if (!spec || spec.isLocal || spec.isOAuth || !(await new CredentialStorage().loadApiKey(id)))
      throw new ApplicationError(404, `供应商 “${id}” 没有可断开的已保存连接。`);
  }

  let defaultPatch: Partial<Settings> | undefined;
  if (!snapshot.disabled && (current.provider === id || snapshot.provider === id)) {
    if (input.replacement) {
      const { provider, model } = input.replacement;
      if (provider === id || !models.some((item) => item.providerName === provider && item.id === model))
        throw new ApplicationError(400, "请选择来自其他供应商的可用替代模型。");
      defaultPatch = { provider, model, effort: "", modelDisabled: false, baseUrl: resolveProviderScopedBaseUrl(durable.baseUrl, provider) };
    } else if (input.disableDefault) {
      defaultPatch = { modelDisabled: true };
    } else {
      throw new ApplicationError(409, "这是当前默认连接。请选择替代模型，或确认关闭新任务的默认模型。");
    }
  }

  try {
    await closeRuntimes();
  } catch {
    throw new ApplicationError(503, "运行时未能关闭，供应商设置已保留。请检查后重试。");
  }

  await withSettingsFileLock(async () => {
    const latest = await loadSettings(undefined, { includeEnvironment: false });
    if (!isDeepStrictEqual(readDefaultModelSettings(latest), readDefaultModelSettings(durable)) ||
        !isDeepStrictEqual(latest.customProviders, durable.customProviders) ||
        await storage.revision() !== credentialRevision) throw changed();

    // Keep the target's row and its effect on defaults in the same file write.
    // Hold this lock through credential cleanup so a failed write can restore
    // the original settings without undoing another writer's changes.
    const writesSettings = Boolean(target || defaultPatch);
    if (writesSettings) await saveSettings({
      ...latest, ...defaultPatch,
      ...(target ? { customProviders: (latest.customProviders ?? []).filter((provider) => provider.id !== id) } : {}),
    });
    try {
      await storage.clearProviderCredentials(id, credentialRevision);
    } catch (error) {
      if (writesSettings) {
        try {
          await saveSettings(latest);
        } catch {
          invalidateConnection(id);
          throw new ApplicationError(503, "凭据未能清理，供应商设置也未能恢复。请重新读取实际状态后处理。");
        }
      }
      if (error instanceof CredentialConflictError) throw changed();
      throw new ApplicationError(503, "凭据未能清理，供应商设置已保留。请检查后重试。");
    }
    invalidateConnection(id);
  });

  try {
    ref.current = ref.reload ? await ref.reload() : await loadSettings();
  } catch {
    throw new ApplicationError(503, "供应商移除已保存，但后台未能重新加载设置。请重新读取实际状态。");
  }
  return id;
}
