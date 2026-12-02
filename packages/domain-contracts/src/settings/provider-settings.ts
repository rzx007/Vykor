export interface ModelInfo {
  id: string;
  label: string;
  provider: string;
  providerName: string;
  hint?: string;
  contextWindow?: number;
  outputLimit?: number;
  reasoning?: boolean;
  reasoningEfforts?: string[];
  vision?: boolean;
  inputModalities?: string[];
  inputCapabilities?: { image: "native" | "unsupported" | "unknown" };
  toolCalling?: boolean;
  status?: "active" | "beta";
}

export interface ModelProviderInfo {
  name: string;
  displayName: string;
  models: ModelInfo[];
}

export interface ProviderDefaultModelSnapshot {
  models: ModelInfo[];
  provider: string | null;
  configuredProvider?: string | null;
  model: string | null;
  effort: string | null;
  disabled: boolean;
  revision: string;
}

export interface UpdateProviderDefaultModelInput {
  expectedRevision: string;
  effort: string | null;
  provider?: string;
  model?: string;
}

export interface RemoveProviderConnectionInput {
  kind: "disconnect" | "remove";
  expectedRevision: string;
  replacement?: { provider: string; model: string };
  disableDefault?: boolean;
}

export interface ProviderInfo {
  name: string;
  displayName: string;
  hasKey: boolean;
  active: boolean;
  local?: boolean;
  custom?: boolean;
  requiresApiKey?: boolean;
  source?: "builtin" | "catalog" | "custom" | "subscription";
}

export interface CustomProviderInput {
  id: string;
  displayName: string;
  baseUrl: string;
  apiFormat: "openai";
  apiKey?: string;
  models: CustomProviderModelInput[];
  headers?: Record<string, string>;
  secretHeaders?: Record<string, string | null>;
}

export interface CustomProviderModelInput {
  id: string;
  displayName: string;
  imageInputSupport?: "native" | "unsupported" | "unknown";
  /** 用户自填的上下文窗口（tokens）；留空时服务端按模型 id 查目录。 */
  contextWindow?: number;
  /** 用户自填的最大输出（tokens）；留空时服务端按模型 id 查目录。 */
  maxOutputTokens?: number;
}

export interface ProviderConfigurationSnapshot {
  provider?: string;
  model?: string;
  modelDisabled: boolean;
  customProviders: Array<{
    id: string;
    baseUrl: string;
    source?: string;
    headers?: Record<string, string>;
    secretHeaderNames?: string[];
    models: Array<Pick<CustomProviderModelInput, "id" | "contextWindow" | "maxOutputTokens">>;
  }>;
}

export interface ConnectCatalogProviderInput {
  apiKey: string;
  headers?: Record<string, string>;
  secretHeaders?: Record<string, string | null>;
}

export interface UpdateCatalogProviderHeadersInput {
  headers: Record<string, string>;
  secretHeaders?: Record<string, string | null>;
}

export interface AuthStatus {
  codex: {
    configured: boolean;
    state: string;
    source: string;
    detail?: string;
    profileLabel?: string;
  };
  storedProviders: string[];
  envProviders: Array<{ name: string; envKey: string }>;
}

export type ProviderAuthConnectionStatus = Pick<AuthStatus, "storedProviders" | "envProviders"> & {
  codex: Pick<AuthStatus["codex"], "configured" | "profileLabel">;
};
