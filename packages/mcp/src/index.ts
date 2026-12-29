import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { randomUUID } from "node:crypto";
import {
  captureMcpAppResources,
  type CapturedMcpAppResources,
} from "./resources/app-resources.js";
export type { CapturedMcpAppResources } from "./resources/app-resources.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { McpRemoteServerConfig, McpServerConfig, Settings } from "@vykor/host-config";
import type { ToolDefinition } from "@vykor/agent-contracts";
import type { EnvironmentProcessExecutor } from "@vykor/environment";
import type { SandboxPolicy } from "@vykor/sandbox";
import { SandboxStdioClientTransport } from "./connections/sandbox-stdio-transport.js";
import type { McpOAuthRuntime } from "./oauth/runtime-auth.js";
import { resolveTransportKind } from "./connections/connection-types.js";
import { McpResultDataError, mcpResultModelText, normalizeMcpToolMetadata, parseMcpCallResultData } from "@vykor/agent-contracts";
import type {
  McpConnection,
  McpConnectionActivation,
  McpResourceInfo,
  McpToolCallResult,
  McpToolInfo,
  McpTransportKind,
  PreparedMcpConnection,
} from "./connections/connection-types.js";

export type { McpServerConfig };
export { resolveTransportKind } from "./connections/connection-types.js";
export type {
  McpConnection,
  McpConnectionActivation,
  McpResourceInfo,
  McpToolCallResult,
  McpToolInfo,
  McpTransportKind,
  PreparedMcpConnection,
} from "./connections/connection-types.js";

export class McpConnectionCleanupError extends Error {
  constructor(readonly serverName: string, cause: unknown) {
    super(`Could not confirm closing MCP server '${serverName}'`, { cause });
    this.name = "McpConnectionCleanupError";
  }
}

class ManagedMcpClient extends Client {
  override close(): Promise<void> {
    const work = super.close();
    // The SDK also calls close without awaiting it when initialization fails.
    void work.catch(() => {});
    return work;
  }
}

export interface CapturedMcpRunResources {
  list(): readonly McpResourceInfo[];
  read(uri: string, signal?: AbortSignal): Promise<string>;
  retain(): () => void;
}

// Apply the same redirect policy to discovery, SSE and tool requests.
function noRedirect(url: string | URL | Request, init?: RequestInit) {
  return fetch(url, { ...init, redirect: "error" });
}

export class McpClientManager {
  private connections = new Map<string, McpConnection>();
  private clients = new Map<string, Client>();
  private transports = new Map<string, Transport>();
  private readonly appGenerations = new WeakMap<Client, string>();
  private readonly runResources = new WeakMap<Client, CapturedMcpRunResources>();
  private readonly runLeases = new Map<Client, number>();
  private readonly retiredClients = new Map<Client, string>();
  private readonly closingClients = new Map<
    Client,
    { name: string; work?: Promise<void> }
  >();

  constructor(
    private readonly options: {
      cwd?: string;
      settings?: Settings;
      sessionId?: string;
      policy?: SandboxPolicy;
      processExecutor?: EnvironmentProcessExecutor;
      oauthRuntime?: McpOAuthRuntime;
    } = {},
  ) {}

  async connect(name: string, config: McpServerConfig, options?: { signal?: AbortSignal; protectCredentials?: boolean }): Promise<McpConnection> {
    const kind = resolveTransportKind(config);
    const transportKind: McpTransportKind =
      typeof kind === "string" ? kind : "stdio";

    const placeholder: McpConnection = {
      name,
      config,
      status: "connecting",
      transport: transportKind,
      authConfigured:
        transportKind === "stdio"
          ? !!config.env
          : !!config.headers ||
            (transportKind === "http" && !!this.options.oauthRuntime),
      tools: [],
      resources: [],
    };
    this.connections.set(name, placeholder);

    if (typeof kind !== "string") {
      // Invalid config: fail this connection in isolation, do not throw.
      placeholder.status = "error";
      placeholder.error = new Error(kind.error);
      return placeholder;
    }

    try {
      const prepared = await this.prepareConnection(name, config, options?.signal, options?.protectCredentials);
      this.connections.set(name, prepared.connection);
      this.clients.set(name, prepared.client);
      this.transports.set(name, prepared.transport);
      return prepared.connection;
    } catch (err) {
      placeholder.status = "error";
      placeholder.error = err instanceof Error ? err : new Error(String(err));
      this.clients.delete(name);
      this.transports.delete(name);
      return placeholder;
    }
  }

  /**
   * Connect and discover a server without publishing it to the current maps.
   *
   * On failure the staged client is closed before reporting the error.
   * Callers must either activate the result or call `discardPreparedConnection()`.
   */
  async prepareConnection(
    name: string,
    config: McpServerConfig,
    signal?: AbortSignal,
    protectCredentials = false,
  ): Promise<PreparedMcpConnection> {
    signal?.throwIfAborted();
    const kind = resolveTransportKind(config);
    if (typeof kind !== "string") throw new Error(kind.error);

    const closing = [...this.closingClients].filter(([, entry]) => entry.name === name);
    if (closing.length) {
      try {
        await Promise.all(closing.map(([client]) => this.closeConnection(name, client)));
      } catch (error) {
        throw new McpConnectionCleanupError(name, error);
      }
      signal?.throwIfAborted();
    }

    const connection: McpConnection = {
      name,
      config,
      status: "connecting",
      transport: kind,
      authConfigured:
        kind === "stdio"
          ? !!config.env
          : !!config.headers ||
            (kind === "http" && !!this.options.oauthRuntime),
      tools: [],
      resources: [],
    };

    const transport = this.createTransport(name, kind, config, protectCredentials);
    const client = new ManagedMcpClient(
      { name: "vykor", version: "0.1.0" },
      { capabilities: {} },
    );
    let closed = false;
    client.onclose = () => {
      closed = true;
      this.retiredClients.delete(client);
      this.runLeases.delete(client);
      if (connection.status !== "disconnected") {
        connection.status = "disconnected";
        connection.error = new Error(`MCP connection closed: ${name}`);
        connection.tools = [];
        connection.resources = [];
      }
      if (this.clients.get(name) === client) {
        this.clients.delete(name);
        this.transports.delete(name);
      }
    };

    let abortStartup: (() => void) | undefined;
    try {
      const request = signal ? { signal: AbortSignal.any([signal]) } : undefined;
      if (signal) {
        const cancelled = new Promise<never>((_, reject) => {
          abortStartup = () => reject(signal.reason);
          signal.addEventListener("abort", abortStartup, { once: true });
        });
        await Promise.race([client.connect(transport, request), cancelled]);
      } else {
        await client.connect(transport);
      }

      const toolsResult = await client.listTools(undefined, request).catch((err) => {
        signal?.throwIfAborted();
        const message = err instanceof Error ? err.message : String(err);
        if (
          !/Method not found/i.test(message) ||
          client.getServerCapabilities?.()?.tools
        ) {
          connection.toolError =
            err instanceof Error ? err : new Error(message);
        }
        return { tools: [] };
      });
      const resourcesResult = await client.listResources(undefined, request).catch((err) => {
        signal?.throwIfAborted();
        const message = err instanceof Error ? err.message : String(err);
        // "Method not found" => server simply does not support resources.
        if (!/Method not found/i.test(message)) {
          connection.resourceError =
            err instanceof Error ? err : new Error(message);
        }
        return { resources: [] };
      });

      connection.tools = (toolsResult.tools as any[]).map((t) => ({
        serverName: name,
        name: t.name,
        description: t.description ?? "",
        inputSchema: (t.inputSchema as Record<string, unknown>) ?? {
          type: "object",
          properties: {},
        },
        ...normalizeMcpToolMetadata(t),
      }));

      connection.resources = (resourcesResult.resources as any[]).map((r) => ({
        serverName: name,
        name: r.name ?? String(r.uri),
        uri: String(r.uri),
        description: r.description ?? "",
      }));

      signal?.throwIfAborted();
      if (closed)
        throw connection.error ?? new Error(`MCP connection closed: ${name}`);
      connection.status = "connected";
      return {
        name,
        connection,
        client,
        transport,
        tools: connection.tools.map((tool) =>
          this.buildToolDefinition(tool, client),
        ),
      };
    } catch (err) {
      try {
        await this.closeConnection(name, client);
      } catch (error) {
        throw new McpConnectionCleanupError(name, error);
      }
      throw err instanceof Error ? err : new Error(String(err));
    } finally {
      if (abortStartup) signal?.removeEventListener("abort", abortStartup);
    }
  }

  async discardPreparedConnection(prepared: PreparedMcpConnection): Promise<void> {
    await this.closeConnection(prepared.name, prepared.client);
  }

  /**
   * Record a failed connection attempt so status and diagnostics stay
   * observable without exposing any staged client or transport.
   */
  recordFailedConnection(
    name: string,
    config: McpServerConfig,
    error: unknown,
  ): McpConnection {
    const kind = resolveTransportKind(config);
    const transportKind: McpTransportKind =
      typeof kind === "string" ? kind : "stdio";
    const connection: McpConnection = {
      name,
      config,
      status: "error",
      transport: transportKind,
      authConfigured:
        transportKind === "stdio"
          ? !!config.env
          : !!config.headers ||
            (transportKind === "http" && !!this.options.oauthRuntime),
      tools: [],
      resources: [],
      error: error instanceof Error ? error : new Error(String(error)),
    };
    this.connections.set(name, connection);
    return connection;
  }

  /**
   * Atomically publish a prepared connection and commit its tools.
   *
   * The manager maps are switched, then `commitTools` runs synchronously, all
   * without awaiting. If the commit throws, the previous maps are restored in
   * the same critical section and the staged resources are returned for
   * out-of-band cleanup. No asynchronous cleanup happens inside this method.
   */
  activatePreparedConnection(
    prepared: PreparedMcpConnection,
    commitTools: (tools: ToolDefinition[]) => void,
  ): McpConnectionActivation {
    const { name } = prepared;
    const previousConnection = this.connections.get(name);
    const previousClient = this.clients.get(name);
    const previousTransport = this.transports.get(name);

    this.connections.set(name, prepared.connection);
    this.clients.set(name, prepared.client);
    this.transports.set(name, prepared.transport);

    try {
      commitTools(prepared.tools);
    } catch (error) {
      if (previousConnection) this.connections.set(name, previousConnection);
      else this.connections.delete(name);
      if (previousClient) this.clients.set(name, previousClient);
      else this.clients.delete(name);
      if (previousTransport) this.transports.set(name, previousTransport);
      else this.transports.delete(name);
      return {
        committed: false,
        error,
        discardPrepared: () => this.discardPreparedConnection(prepared),
      };
    }

    return {
      committed: true,
      closePrevious: async () => {
        if (!previousClient) return;
        if ((this.runLeases.get(previousClient) ?? 0) > 0) {
          this.retiredClients.set(previousClient, name);
          return;
        }
        await this.closeConnection(name, previousClient);
      },
    };
  }

  /** Keep the clients captured by one active Run until it settles. */
  retainCurrentConnections(): () => void {
    return this.retainClients([...this.clients.values()]);
  }

  retainCapturedConnections(resources: Iterable<CapturedMcpRunResources>): () => void {
    const releases = [...resources].map(resource => resource.retain());
    return () => { for (const release of releases) release(); };
  }

  private retainClients(captured: readonly Client[]): () => void {
    for (const client of captured) {
      this.runLeases.set(client, (this.runLeases.get(client) ?? 0) + 1);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const client of captured) {
        const remaining = (this.runLeases.get(client) ?? 1) - 1;
        if (remaining > 0) this.runLeases.set(client, remaining);
        else {
          this.runLeases.delete(client);
          const name = this.retiredClients.get(client);
          if (name) {
            void this.closeConnection(name, client).catch(() => {
              process.stderr.write("[mcp] Deferred connection close failed\n");
            });
          }
        }
      }
    };
  }

  /** Build the SDK transport for a resolved kind. */
  private createTransport(
    name: string,
    kind: McpTransportKind,
    config: McpServerConfig,
    protectCredentials: boolean,
  ): Transport {
    switch (kind) {
      case "http": {
        const remote = config as McpRemoteServerConfig;
        const hasExplicitAuthorization = Object.keys(remote.headers ?? {}).some(
          (key) => key.toLowerCase() === "authorization",
        );
        return new StreamableHTTPClientTransport(new URL(config.url!), {
          requestInit: { headers: config.headers },
          fetch: protectCredentials ? noRedirect :
            !hasExplicitAuthorization && this.options.oauthRuntime
              ? this.options.oauthRuntime.createFetch(name, remote)
              : undefined,
        });
      }
      case "sse":
        return new SSEClientTransport(new URL(config.url!), {
          ...(protectCredentials && { fetch: noRedirect }),
          requestInit: { headers: config.headers },
        });
      case "stdio":
      default:
        return new SandboxStdioClientTransport({
          command: config.command!,
          args: config.args,
          env: config.env as Record<string, string> | undefined,
          cwd: config.cwd ?? this.options.cwd,
          settings: this.options.settings,
          sessionId: this.options.sessionId,
          policy: this.options.policy,
          processExecutor: this.options.processExecutor,
        });
    }
  }

  async connectAll(servers: Record<string, McpServerConfig>): Promise<void> {
    await Promise.allSettled(
      Object.entries(servers).map(([name, config]) =>
        this.connect(name, config),
      ),
    );
  }

  /**
   * Close one connection and clear its local maps.
   *
   * Published state is cleared. An unconfirmed close remains available for retry.
   */
  async disconnect(name: string): Promise<void> {
    const closing = new Set<Client>();
    const client = this.clients.get(name);
    if (client) closing.add(client);
    for (const [retired, owner] of this.retiredClients)
      if (owner === name) closing.add(retired);
    for (const [pending, entry] of this.closingClients)
      if (entry.name === name) closing.add(pending);

    this.clients.delete(name);
    this.transports.delete(name);
    const connection = this.connections.get(name);
    if (connection) {
      connection.status = "disconnected";
      connection.tools = [];
      connection.resources = [];
      this.connections.delete(name);
    }

    const results = await Promise.allSettled([...closing].map(item => this.closeConnection(name, item)));
    const failure = results.find(result => result.status === "rejected");
    if (failure) throw failure.reason;
  }

  async disconnectAll(): Promise<void> {
    const failures: unknown[] = [];
    const names = new Set([
      ...this.connections.keys(),
      ...this.retiredClients.values(),
      ...[...this.closingClients.values()].map(entry => entry.name),
    ]);
    for (const name of names) {
      try {
        await this.disconnect(name);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) throw failures[0];
  }

  async reconnect(
    name: string,
    config?: McpServerConfig,
  ): Promise<McpConnection | undefined> {
    if (config) {
      await this.disconnect(name);
      return this.connect(name, config);
    }
    const existing = this.connections.get(name);
    if (existing) {
      await this.disconnect(name);
      return this.connect(name, existing.config);
    }
    return undefined;
  }

  getConnection(name: string): McpConnection | undefined {
    return this.connections.get(name);
  }

  /** Resource-only host port bound to the original live connection generation. */
  captureAppResources(name: string): CapturedMcpAppResources | undefined {
    const client = this.clients.get(name);
    const connection = this.connections.get(name);
    if (!client || connection?.status !== "connected") return undefined;
    let generation = this.appGenerations.get(client);
    if (!generation) {
      generation = randomUUID();
      this.appGenerations.set(client, generation);
    }
    return captureMcpAppResources(
      client,
      generation,
      () =>
        this.clients.get(name) === client &&
        this.connections.get(name) === connection &&
        connection.status === "connected",
    );
  }

  /** A Run may use its original client while an atomic reconnect keeps it alive. */
  captureRunResources(name: string): CapturedMcpRunResources | undefined {
    const client = this.clients.get(name);
    const connection = this.connections.get(name);
    if (!client || connection?.status !== "connected") return undefined;
    let resources = this.runResources.get(client);
    if (!resources) {
      resources = Object.freeze({
        retain: () => this.retainClients(this.hasRunClient(name, client) ? [client] : []),
        list: () => this.hasRunClient(name, client) ? connection.resources : [],
        read: async (uri: string, signal?: AbortSignal) => {
          if (!this.hasRunClient(name, client)) throw new Error(this.runClientUnavailable(name));
          return await this.readClientResource(client, uri, signal);
        },
      });
      this.runResources.set(client, resources);
    }
    return resources;
  }

  getConnections(): readonly McpConnection[] {
    return [...this.connections.values()];
  }

  getConnectedTools(): McpToolInfo[] {
    return [...this.connections.values()].flatMap((c) =>
      c.status === "connected" ? c.tools : [],
    );
  }

  getConnectedResources(): McpResourceInfo[] {
    return [...this.connections.values()].flatMap((c) =>
      c.status === "connected" ? c.resources : [],
    );
  }

  getAsToolDefinitions(): ToolDefinition[] {
    return this.getConnectedTools().map((tool) =>
      this.buildToolDefinition(tool, this.clients.get(tool.serverName)),
    );
  }

  /**
   * Build a Tool Definition bound to one concrete client.
   *
   * A captured Run uses the current or retained original client.
   */
  private buildToolDefinition(
    tool: McpToolInfo,
    client: Client | undefined,
  ): ToolDefinition {
    const { serverName, name } = tool;
    return {
      name: `mcp__${serverName}__${name}`,
      description: `[${serverName}] ${tool.description}`,
      inputSchema: tool.inputSchema,
      ...(tool.ui ? { ui: tool.ui } : {}),
      ...(tool.annotations ? { annotations: tool.annotations } : {}),
      execute: async (input, context) => {
        if (!client || !this.hasRunClient(serverName, client)) {
          return {
            content: [
              {
                type: "text",
                text: this.runClientUnavailable(serverName),
              },
            ],
            isError: true,
          };
        }
        const result = await this.callClientTool(
          client,
          name,
          input,
          context.abortSignal,
        );
        return {
          content: [{ type: "text" as const, text: result.content }],
          isError: result.isError,
          ...(result.mcpResult ? { mcpResult: result.mcpResult } : {}),
          executionState: result.executionState,
          failureKind: result.failureKind,
        };
      },
    };
  }

  private hasRunClient(name: string, client: Client): boolean {
    return this.clients.get(name) === client || this.retiredClients.get(client) === name;
  }

  private runClientUnavailable(name: string): string {
    return `MCP connection changed or closed: ${name}. Start a new Run to use the current connection.`;
  }

  private closeConnection(name: string, client: Client): Promise<void> {
    const existing = this.closingClients.get(client)?.work;
    if (existing) return existing;
    this.retiredClients.delete(client);
    const work = Promise.resolve().then(() => client.close()).then(() => {
      this.closingClients.delete(client);
    }, error => {
      this.closingClients.set(client, { name });
      throw error;
    });
    this.closingClients.set(client, { name, work });
    return work;
  }

  async callTool(
    serverName: string,
    toolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<McpToolCallResult> {
    const client = this.clients.get(serverName);
    if (!client) {
      throw new Error(`MCP server not found: ${serverName}`);
    }

    return await this.callClientTool(client, toolName, args, signal);
  }

  private async callClientTool(
    client: Client,
    toolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<McpToolCallResult> {
    try {
      const result = await client.callTool(
        { name: toolName, arguments: args },
        undefined,
        signal ? { signal } : undefined,
      );
      const mcpResult = parseMcpCallResultData(result);
      return {
        content: mcpResultModelText(mcpResult),
        isError: mcpResult.isError === true,
        mcpResult,
        executionState: "completed",
      };
    } catch (err) {
      return {
        // SDK validation errors may contain the rejected response's private _meta.
        content:
          err instanceof McpResultDataError
            ? err.message
            : "MCP tool call failed: response or transport error.",
        isError: true,
        executionState: "unknown",
        failureKind: "transport",
      };
    }
  }

  async readResource(
    serverName: string,
    uri: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const client = this.clients.get(serverName);
    if (!client) {
      throw new Error(`MCP server not found: ${serverName}`);
    }
    return await this.readClientResource(client, uri, signal);
  }

  private async readClientResource(client: Client, uri: string, signal?: AbortSignal): Promise<string> {
    const result = await client.readResource(
      { uri },
      signal ? { signal } : undefined,
    );
    const parts: string[] = [];
    for (const item of result.contents as any[]) {
      if (item.text !== undefined) {
        parts.push(item.text);
      } else if (item.blob !== undefined) {
        parts.push(item.blob);
      } else {
        parts.push(JSON.stringify(item));
      }
    }
    return parts.join("\n").trim();
  }
}

export { McpOAuthError } from "./oauth/errors.js";
export {
  assertIssuer,
  assertOAuthEndpoint,
  assertScopeSubset,
  parseScopes,
} from "./oauth/security.js";
export {
  createOAuthCallback,
  type OAuthCallbackController,
} from "./oauth/callback.js";
export { resolveMcpAuthMode, resolveMcpOAuthStatus } from "./oauth/status.js";
export {
  buildMcpAuthServerSnapshot,
  createMcpServerIdentity,
  fingerprintMcpEndpoint,
  normalizeMcpEndpoint,
  summarizeMcpEndpoint,
  type BuildMcpAuthServerSnapshotInput,
} from "./oauth/snapshot.js";
export {
  loginMcpOAuth,
  revokeMcpOAuthCredential,
  type McpOAuthCredentialStore,
  type McpOAuthLoginDeps,
  type McpOAuthLoginInput,
  type McpOAuthLoginResult,
} from "./oauth/login.js";
export { McpOAuthRuntime } from "./oauth/runtime-auth.js";
export { verifyMcpOAuthConnection } from "./oauth/verify-connection.js";

export {
  createUnavailableMcpRuntimeCoordinator,
  type McpRuntimeConnectionCoordinator,
  type ActiveMcpRuntimeHandle,
  type McpRuntimeRegistry,
} from "./connections/runtime-coordination.js";
