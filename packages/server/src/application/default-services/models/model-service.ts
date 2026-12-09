import {
  PROVIDERS,
  createModelCatalogService,
  findByName,
  type ModelsDevCatalog,
  type ModelsDevModel,
} from "@vykor/api";
import { CredentialStorage } from "@vykor/auth";
import { createCodexModelList } from "./codex-model-list.js";
import type { CustomProviderModelSettings } from "@vykor/host-config";

import type {
  ModelInfo,
  ModelProviderInfo,
  ModelService,
} from "../../settings-api.js";
import { readCurrentSettings, type DaemonSettingsRef } from "../shared.js";
import {
  readCatalogProvider,
  catalogProviderModelIds,
  reasoningEffortsFromModel,
} from "./catalog-provider-mapping.js";
import { resolveModelLimit } from "./model-limit-resolution.js";
import {
  modelInputCapabilities,
  normalizeInputSupport,
} from "../../attachments/routing/attachment-capabilities.js";

export function createDefaultModelService(
  ref?: DaemonSettingsRef,
): ModelService {
  const catalogService = createModelCatalogService();
  const listCodexModels = createCodexModelList();
  return {
    async list(options = {}): Promise<ModelProviderInfo[]> {
      // Auth/provider mutations use separate instances; do not retain their old credentials across requests.
      const storage = new CredentialStorage();
      const [catalog, codexModels, current] = await Promise.all([
        catalogService.load(options),
        listCodexModels(),
        ref ? readCurrentSettings(ref) : undefined,
      ]);
      const result: ModelProviderInfo[] = [];

      for (const spec of PROVIDERS) {
        if (spec.name === "codex") {
          const models = codexModels.map(model =>
            toModelInfo(spec.name, spec.displayName, model.id, model),
          );
          if (models.length) result.push({ name: spec.name, displayName: spec.displayName, models });
          continue;
        }
        if (!(await isProviderConnected(spec.name, storage))) continue;
        const catalogProvider = readCatalogProvider(catalog, spec.name);
        if (!catalogProvider?.models) continue;

        const models = Object.entries(catalogProvider.models)
          .filter(
            ([, model]) =>
              model.status !== "deprecated" && model.status !== "alpha",
          )
          .map(([id, model]) =>
            toModelInfo(spec.name, spec.displayName, model.id ?? id, model),
          );
        if (models.length === 0) continue;

        result.push({
          name: spec.name,
          displayName: spec.displayName,
          models,
        });
      }

      for (const provider of current?.customProviders ?? []) {
        const catalogModels =
          provider.source === "models.dev"
            ? indexCatalogModels(catalog, provider.id)
            : undefined;
        const configuredModels: CustomProviderModelSettings[] = catalogModels
          ? catalogProviderModelIds(catalog, provider.id).map(id => ({
              id, displayName: catalogModels.get(id)?.name ?? id,
            }))
          : provider.models;
        const limitInput = (providerId: string, modelId: string) => ({
          catalog,
          customProviders: current?.customProviders,
          provider: providerId,
          model: modelId,
        });
        result.push({
          name: provider.id,
          displayName: provider.displayName,
          models: configuredModels.map((model) => {
            const catalogModel = catalogModels?.get(model.id);
            const contextWindow = resolveModelLimit(
              "context",
              limitInput(provider.id, model.id),
            );
            const outputLimit = resolveModelLimit(
              "output",
              limitInput(provider.id, model.id),
            );
            const base: ModelInfo = catalogModel
              ? toModelInfo(
                  provider.id,
                  provider.displayName,
                  model.id,
                  catalogModel,
                )
              : {
                  id: model.id,
                  label: model.displayName,
                  provider: provider.displayName,
                  providerName: provider.id,
                  status: "active",
                  inputCapabilities: {
                    image: normalizeInputSupport(model.imageInputSupport),
                  },
                };
            return {
              ...base,
              ...(contextWindow !== undefined ? { contextWindow } : {}),
              ...(outputLimit !== undefined ? { outputLimit } : {}),
            };
          }),
        });
      }

      return result;
    },
  };
}

function modelHint(model: ModelsDevModel): string | undefined {
  const cost = model.cost;
  if (cost && cost.input === 0 && cost.output === 0) return "Free";
  return undefined;
}

function modelVision(model: ModelsDevModel): boolean | undefined {
  const input = model.modalities?.input;
  if (!input) return undefined;
  return (
    input.includes("image") || input.includes("pdf") || input.includes("video")
  );
}

/** Index catalog models the same way direct-api-key providers expose their ids. */
function indexCatalogModels(
  catalog: ModelsDevCatalog,
  providerName: string,
): Map<string, ModelsDevModel> | undefined {
  const provider = readCatalogProvider(catalog, providerName);
  if (!provider?.models) return undefined;
  const map = new Map<string, ModelsDevModel>();
  for (const [key, model] of Object.entries(provider.models)) {
    const id =
      typeof model.id === "string" && model.id.trim() ? model.id.trim() : key;
    map.set(id, model);
  }
  return map;
}

function toModelInfo(
  providerName: string,
  providerDisplayName: string,
  id: string,
  model: ModelsDevModel,
): ModelInfo {
  const inputModalities = model.modalities?.input?.filter(
    (item) => item.trim().length > 0,
  );
  const reasoningEfforts = reasoningEffortsFromModel(model);
  return {
    id,
    label: model.name ?? model.id ?? id,
    provider: providerDisplayName,
    providerName,
    ...(modelHint(model) ? { hint: modelHint(model) } : {}),
    ...(typeof model.limit?.context === "number"
      ? { contextWindow: model.limit.context }
      : {}),
    ...(typeof model.limit?.output === "number"
      ? { outputLimit: model.limit.output }
      : {}),
    ...(typeof model.reasoning === "boolean"
      ? { reasoning: model.reasoning }
      : {}),
    ...(reasoningEfforts ? { reasoningEfforts } : {}),
    ...(typeof modelVision(model) === "boolean"
      ? { vision: modelVision(model) }
      : {}),
    ...(inputModalities && inputModalities.length > 0
      ? { inputModalities }
      : {}),
    inputCapabilities: modelInputCapabilities(model),
    ...(typeof model.tool_call === "boolean"
      ? { toolCalling: model.tool_call }
      : {}),
    ...(model.status === "beta"
      ? { status: "beta" as const }
      : { status: "active" as const }),
  };
}

async function isProviderConnected(
  providerName: string,
  storage: CredentialStorage,
): Promise<boolean> {
  const spec = findByName(providerName);
  if (!spec) return false;
  if (spec.isLocal) return true;
  if (await storage.loadApiKey(providerName)) return true;
  return !!(spec.envKey && process.env[spec.envKey]);
}
