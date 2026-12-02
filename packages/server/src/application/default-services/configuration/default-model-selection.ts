import { createHash } from "node:crypto";
import { CredentialStorage } from "@vykor/auth";
import { SettingsConflictError } from "@vykor/host-config";
import type { DefaultModelSettings, ModelInfo, ModelService, SettingsService } from "../../settings-api.js";

function nonempty(value: unknown): string | null {
  return (typeof value === "string" && value.trim()) || null;
}

export function readDefaultModelSettings(settings: { provider?: unknown; model?: unknown; effort?: unknown; modelDisabled?: unknown; baseUrl?: unknown }): DefaultModelSettings {
  return {
    provider: nonempty(settings.provider),
    model: nonempty(settings.model),
    effort: nonempty(settings.effort),
    disabled: settings.modelDisabled === true,
    baseUrl: nonempty(settings.baseUrl),
  };
}

export function projectDefaultModel(modelSettings: DefaultModelSettings, models: ModelInfo[], bootId: string, credentialRevision: string, customProviders: unknown) {
  let { provider, model } = modelSettings;
  if (modelSettings.disabled) {
    provider = model = null;
  } else {
    if (provider === "auto" || provider?.toLowerCase() === "configured") provider = null;
    const providerModels = provider && models.filter((item) => item.providerName === provider);
    if (providerModels && providerModels.length > 0) {
      if (!providerModels.some((item) => item.id === model)) model = providerModels[0]!.id;
    } else if (model) {
      const matching = models.filter((item) => item.id === model);
      if (!provider || matching.length === 1) provider = matching[0]?.providerName ?? provider;
    } else {
      model = models[0]?.id ?? null;
      provider = models[0]?.providerName ?? null;
    }
  }
  const revision = createHash("sha256").update(JSON.stringify([bootId, modelSettings, provider, model, credentialRevision, customProviders])).digest("hex");
  return {
    models, provider, model,
    configuredProvider: modelSettings.provider === "auto" ? null : modelSettings.provider,
    effort: modelSettings.effort, disabled: modelSettings.disabled, revision,
  };
}

export async function readProviderDefaultModel(settings: SettingsService, catalog: ModelService, bootId: string) {
  const credentialRevision = await new CredentialStorage().revision();
  const saved = await settings.get();
  const groups = await catalog.list();
  const configured = { settings: readDefaultModelSettings(saved), customProviders: saved.customProviders };
  return { configured, snapshot: projectDefaultModel(configured.settings, groups.flatMap((group) => group.models), bootId, credentialRevision, configured.customProviders) };
}

export async function updateProviderDefaultModel(settings: SettingsService, catalog: ModelService, bootId: string, input: {
  expectedRevision: string;
  effort: string | null;
  selection?: { provider: string; model: string };
}) {
  const { configured, snapshot } = await readProviderDefaultModel(settings, catalog, bootId);
  if (input.expectedRevision !== snapshot.revision) throw new SettingsConflictError("defaultModel");

  const { provider, model } = input.selection ?? snapshot;
  const selected = snapshot.models.find((item) => item.providerName === provider && item.id === model);
  if (!selected) throw new Error("请选择已配置供应商实际列出的模型。");
  const effort = input.effort?.trim() ?? "";
  if (effort && !selected.reasoningEfforts?.includes(effort)) throw new Error("所选模型不支持该推理强度。");

  const saved = await settings.patch({
    ...(input.selection ? { ...input.selection, modelDisabled: false } : {}),
    effort,
  }, configured);
  return { ...saved, snapshot: projectDefaultModel(readDefaultModelSettings(saved.settings), snapshot.models, bootId,
    await new CredentialStorage().revision(), saved.settings.customProviders) };
}
