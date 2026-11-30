export { AnthropicClient } from "./providers/anthropic";
export {
  CodexSubscriptionClient,
  buildCodexHeaders,
  resolveCodexUrl,
} from "./providers/codex";
export { isValidGeneratedPng, MAX_GENERATED_IMAGE_BYTES } from "./providers/media/generated-png";
export { OpenAICompatibleClient } from "./providers/openai";
export {
  PROVIDERS,
  detectProvider,
  detectProviderFromEnv,
  findByName,
  resolveProviderScopedBaseUrl,
  providerInputCapabilities,
} from "./providers/registry";
export type {
  ProviderSpec,
  ProviderConfig,
  BackendType,
  ProviderInputCapabilities,
} from "./providers/registry";
export {
  CODEX_DEFAULT_MODEL,
  ModelCatalogService,
  createModelCatalogService,
} from "./models/catalog";
export {
  listDirectApiKeyCatalogProviders,
  toDirectApiKeyProvider,
} from "./models/direct-api-key-providers";
export type { DirectApiKeyCatalogProvider } from "./models/direct-api-key-providers";
export type {
  ModelsDevCatalog,
  ModelsDevProvider,
  ModelsDevModel,
  ModelsDevCost,
} from "./models/catalog";

export {
  AuthenticationFailure,
  RateLimitFailure,
  RequestFailure,
} from "./errors";
export {
  VYKOR_USER_AGENT,
  RequestHeaderTemplateError,
  expandRequestHeaderTemplates,
  normalizeRequestHeaderTemplates,
} from "./providers/requests/request-header-templates";
export type { RequestHeaderTemplateContext } from "./providers/requests/request-header-templates";
