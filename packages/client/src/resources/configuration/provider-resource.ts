import type {
  ConnectCatalogProviderInput, CustomProviderInput, ModelProviderInfo, ProviderConnectionTestResult,
  ProviderConfigurationSnapshot, ProviderDefaultModelSnapshot, ProviderInfo, RemoveProviderConnectionInput,
  UpdateCatalogProviderHeadersInput, UpdateProviderDefaultModelInput,
} from "@vykor/protocol";
import type { HttpTransport } from "../../transport/http-transport.js";

type RequestOptions = { signal?: AbortSignal };

export class ProviderResource {
  constructor(private readonly transport: HttpTransport) {}

  configuration(options: RequestOptions = {}): Promise<ProviderConfigurationSnapshot> {
    return this.transport.request("/providers/configuration", options);
  }

  async listProviders(options: RequestOptions = {}): Promise<ProviderInfo[]> {
    const { providers } = await this.transport.request<{ providers: ProviderInfo[] }>("/providers", options);
    return providers;
  }

  getDefaultModel(options: RequestOptions = {}): Promise<ProviderDefaultModelSnapshot> {
    return this.transport.request("/providers/default-model", options);
  }

  updateDefaultModel(input: UpdateProviderDefaultModelInput, options: RequestOptions = {}): Promise<ProviderDefaultModelSnapshot> {
    return this.transport.request("/providers/default-model", { ...options, method: "PATCH", body: input });
  }

  testConnection(input: { provider: string; model: string }, options: RequestOptions = {}): Promise<ProviderConnectionTestResult> {
    return this.transport.request("/providers/connection-test", { ...options, method: "POST", body: input });
  }

  async listVerifiedConnections(options: RequestOptions = {}): Promise<Record<string, { model: string; checkedAt: number }>> {
    const { verified } = await this.transport.request<{ verified: Record<string, { model: string; checkedAt: number }> }>(
      "/providers/connection-test", options,
    );
    return verified;
  }

  async createCustomProvider(input: CustomProviderInput, options: RequestOptions = {}): Promise<ProviderInfo> {
    const { provider } = await this.transport.request<{ provider: ProviderInfo }>("/providers/custom", {
      ...options, method: "POST", body: input,
    });
    return provider;
  }

  async connectCatalogProvider(
    { provider: target, ...body }: ConnectCatalogProviderInput & { provider: string }, options: RequestOptions = {},
  ): Promise<ProviderInfo> {
    const { provider } = await this.transport.request<{ provider: ProviderInfo }>(
      `/providers/catalog/${encodeURIComponent(target)}/connect`, { ...options, method: "POST", body },
    );
    return provider;
  }

  async updateCatalogProviderHeaders(
    { provider: target, ...body }: UpdateCatalogProviderHeadersInput & { provider: string }, options: RequestOptions = {},
  ): Promise<ProviderInfo> {
    const { provider } = await this.transport.request<{ provider: ProviderInfo }>(
      `/providers/catalog/${encodeURIComponent(target)}`, { ...options, method: "PATCH", body },
    );
    return provider;
  }

  async updateCustomProvider(input: { provider: string; value: CustomProviderInput }, options: RequestOptions = {}): Promise<ProviderInfo> {
    const { provider } = await this.transport.request<{ provider: ProviderInfo }>(
      `/providers/custom/${encodeURIComponent(input.provider)}`, { ...options, method: "PATCH", body: input.value },
    );
    return provider;
  }

  removeConnection(
    { provider, ...body }: RemoveProviderConnectionInput & { provider: string }, options: RequestOptions = {},
  ): Promise<{ provider: string }> {
    return this.transport.request(`/providers/${encodeURIComponent(provider)}/removal`, { ...options, method: "POST", body });
  }

  async refreshModels(options: RequestOptions = {}): Promise<ModelProviderInfo[]> {
    const { providers } = await this.transport.request<{ providers: ModelProviderInfo[] }>(
      "/models", { ...options, query: { refresh: true } },
    );
    return providers;
  }
}
