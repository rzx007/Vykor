import {
  parseOAuthOperationEvent, type McpConfigOperationResult, type McpOAuthLoginInput, type McpOAuthLoginResponse,
  type McpOAuthStatusSnapshot, type McpRuntimeSyncResult, type McpServerSummary, type OAuthOperationEvent, type OAuthOperationView,
} from "@vykor/protocol";
import type { HttpTransport } from "../../transport/http-transport.js";
import { streamServerSentEvents } from "../../transport/sse-transport.js";

const configuredServers = "/mcp/configuration/servers";

/**
 * MCP runtime control and OAuth operation resource.
 *
 * Runtime synchronization uses the server name and endpoint fingerprint.
 * The OAuth routes handle authorization callbacks and operation receipts.
 */
export class McpResource {
  constructor(private readonly transport: HttpTransport) {}

  list(options: { signal?: AbortSignal } = {}): Promise<{ servers: McpServerSummary[] }> {
    return this.transport.request("/mcp/configuration", { signal: options.signal });
  }

  async getConfig(name: string, options: { signal?: AbortSignal } = {}): Promise<Record<string, unknown>> {
    const { config } = await this.transport.request<{ config: Record<string, unknown> }>(
      `${configuredServers}/${encodeURIComponent(name)}`, { signal: options.signal },
    );
    return config;
  }

  exportConfig(options: { signal?: AbortSignal } = {}): Promise<{ mcpServers: Record<string, unknown> }> {
    return this.transport.request("/mcp/configuration/export", { signal: options.signal });
  }

  add(input: { name: string; config: Record<string, unknown> }, options: { signal?: AbortSignal } = {}): Promise<McpConfigOperationResult> {
    return this.transport.request(configuredServers, { method: "POST", body: input, signal: options.signal });
  }

  update(input: { name: string; config: Record<string, unknown>; expectedConfig: Record<string, unknown> }, options: { signal?: AbortSignal } = {}): Promise<McpConfigOperationResult> {
    const { name, config, expectedConfig } = input;
    return this.transport.request(`${configuredServers}/${encodeURIComponent(name)}`, { method: "PATCH", body: { config, expectedConfig }, signal: options.signal });
  }

  remove(name: string, options: { signal?: AbortSignal } = {}): Promise<McpConfigOperationResult> {
    return this.transport.request(`${configuredServers}/${encodeURIComponent(name)}`, { method: "DELETE", signal: options.signal });
  }

  setEnabled(input: { name: string; enabled: boolean }, options: { signal?: AbortSignal } = {}): Promise<McpConfigOperationResult> {
    return this.transport.request(`${configuredServers}/${encodeURIComponent(input.name)}/enabled`, { method: "PUT", body: { enabled: input.enabled }, signal: options.signal });
  }

  async runtimeStatus(
    name: string,
    fingerprint: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<McpRuntimeSyncResult> {
    return await this.transport.request<McpRuntimeSyncResult>(
      this.transport.path(
        `/mcp/${encodeURIComponent(name)}/runtime-status`,
        { fingerprint },
      ),
      { signal: options.signal },
    );
  }

  async synchronize(
    name: string,
    fingerprint: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<McpRuntimeSyncResult> {
    return await this.transport.request<McpRuntimeSyncResult>(
      `/mcp/${encodeURIComponent(name)}/synchronize`,
      { method: "POST", body: { fingerprint }, signal: options.signal },
    );
  }

  /**
   * Ask every active Runtime to re-check the latest global config for `name`.
   * Only the server name crosses the wire.
   */
  async reconcileGlobal(
    name: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<McpRuntimeSyncResult> {
    return await this.transport.request<McpRuntimeSyncResult>(
      `/mcp/${encodeURIComponent(name)}/reconcile-global`,
      { method: "POST", body: {}, signal: options.signal },
    );
  }

  // --- MCP OAuth login operations -----------------------------------------

  async authStatus(options: { signal?: AbortSignal } = {}): Promise<McpOAuthStatusSnapshot> {
    return await this.transport.request<McpOAuthStatusSnapshot>("/mcp/oauth/status", { signal: options.signal });
  }

  async startLogin(
    name: string,
    input: McpOAuthLoginInput,
    options: { signal?: AbortSignal } = {},
  ): Promise<McpOAuthLoginResponse> {
    return await this.transport.request<McpOAuthLoginResponse>(
      `/mcp/${encodeURIComponent(name)}/oauth/login`,
      { method: "POST", body: input, signal: options.signal },
    );
  }

  async getLogin(loginId: string, options: { signal?: AbortSignal } = {}): Promise<OAuthOperationView> {
    return await this.transport.request<OAuthOperationView>(
      `/mcp/oauth/operations/${encodeURIComponent(loginId)}`,
      { signal: options.signal },
    );
  }

  getLoginRequest(
    { name, requestId, oauthInstanceId }: { name: string; requestId: string; oauthInstanceId: string },
    options: { signal?: AbortSignal } = {},
  ): Promise<McpOAuthLoginResponse> {
    return this.transport.request(`/mcp/${encodeURIComponent(name)}/oauth/requests/${encodeURIComponent(requestId)}`, {
      query: { oauthInstanceId }, signal: options.signal,
    });
  }

  async submitCallback(
    loginId: string,
    callbackUrl: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<OAuthOperationView> {
    return await this.transport.request<OAuthOperationView>(
      `/mcp/oauth/operations/${encodeURIComponent(loginId)}/callback`,
      { method: "POST", body: { callbackUrl }, signal: options.signal },
    );
  }

  async cancelLogin(loginId: string, options: { signal?: AbortSignal } = {}): Promise<OAuthOperationView> {
    return await this.transport.request<OAuthOperationView>(
      `/mcp/oauth/operations/${encodeURIComponent(loginId)}`,
      { method: "DELETE", signal: options.signal },
    );
  }

  async logout(name: string, options: { signal?: AbortSignal } = {}): Promise<McpOAuthStatusSnapshot> {
    return await this.transport.request<McpOAuthStatusSnapshot>(
      `/mcp/${encodeURIComponent(name)}/oauth/logout`,
      { method: "POST", body: {}, signal: options.signal },
    );
  }

  async *watchLogin(
    loginId: string,
    options: { signal?: AbortSignal } = {},
  ): AsyncIterable<OAuthOperationEvent> {
    const response = await this.transport.requestResponse(
      `/mcp/oauth/operations/${encodeURIComponent(loginId)}/events`,
      { signal: options.signal },
    );
    if (!response.body) return;
    try {
      yield* streamServerSentEvents<OAuthOperationEvent>(async () => response.body!, parseOAuthOperationEvent);
    } finally {
      await response.body.cancel().catch(() => undefined);
    }
  }
}
