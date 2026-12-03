import type { ProviderConfigurationSnapshot, SettingsPreferences } from "@vykor/protocol";
import { isRecord, type JsonRecord } from "../support.js";

function isAutoReviewMode(value: unknown): boolean {
  return value === "off" || value === "risk_based";
}

export function isSettingsPreferencesPatch(body: JsonRecord): boolean {
  const keys = Object.keys(body);
  if (keys.length === 1)
    return typeof body.systemPrompt === "string" || typeof body.showReasoning === "boolean";
  if (keys.length !== 2) return false;
  return (isRecord(body.autoReview) && Object.keys(body.autoReview).length === 1 &&
      isAutoReviewMode(body.autoReview.mode) && isAutoReviewMode(body.expectedAutoReviewMode)) ||
    (Number.isSafeInteger(body.maxTurns) && Number.isSafeInteger(body.expectedMaxTurns)) ||
    (isRecord(body.permission) && isRecord(body.expectedPermission)) ||
    (isRecord(body.sandbox) && isRecord(body.expectedSandbox));
}

export function settingsPreferences(settings: JsonRecord): SettingsPreferences {
  return {
    systemPrompt: typeof settings.systemPrompt === "string" ? settings.systemPrompt : "",
    showReasoning: settings.showReasoning === true,
    autoReview: { mode: isRecord(settings.autoReview) && settings.autoReview.mode === "risk_based" ? "risk_based" : "off" },
    maxTurns: Number.isSafeInteger(settings.maxTurns) && Number(settings.maxTurns) >= 0 ? Number(settings.maxTurns) : null,
    maxTurnsEditable: settings.maxTurnsEditable === true,
    ...(typeof settings.maxTurnsReason === "string" ? { maxTurnsReason: settings.maxTurnsReason } : {}),
  };
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export function providerConfiguration(settings: JsonRecord): ProviderConfigurationSnapshot {
  const configured = Array.isArray(settings.customProviders) ? settings.customProviders.filter(isRecord) : [];
  return {
    ...(typeof settings.provider === "string" ? { provider: settings.provider } : {}),
    ...(typeof settings.model === "string" ? { model: settings.model } : {}),
    modelDisabled: settings.modelDisabled === true,
    customProviders: configured.flatMap((provider) => {
      if (typeof provider.id !== "string" || typeof provider.baseUrl !== "string") return [];
      const names = Array.isArray(provider.secretHeaderNames)
        ? provider.secretHeaderNames.filter((name): name is string => typeof name === "string")
        : undefined;
      const secretNames = new Set(names?.map((name) => name.toLowerCase()));
      const headers = isRecord(provider.headers)
        ? Object.fromEntries(Object.entries(provider.headers).filter(
          (entry): entry is [string, string] => typeof entry[1] === "string" && !secretNames.has(entry[0].toLowerCase()),
        ))
        : undefined;
      const models = Array.isArray(provider.models) ? provider.models.filter(isRecord) : [];
      return [{
        id: provider.id,
        baseUrl: provider.baseUrl,
        ...(typeof provider.source === "string" ? { source: provider.source } : {}),
        ...(headers ? { headers } : {}),
        ...(names ? { secretHeaderNames: names } : {}),
        models: models.flatMap((model) => {
          if (typeof model.id !== "string") return [];
          const contextWindow = positiveInteger(model.contextWindow);
          const maxOutputTokens = positiveInteger(model.maxOutputTokens);
          return [{ id: model.id, contextWindow, maxOutputTokens }];
        }),
      }];
    }),
  };
}
