import type { HttpTransport } from "../../transport/http-transport.js"
import { streamServerSentEvents } from "../../transport/sse-transport.js"
import {
  parseClosePluginAppInput,
  parseOpenPluginAppInput,
  parsePluginAppConversationRequest,
  parsePluginAppSource,
  parsePluginAppToolRequest,
  type ClosePluginAppInput,
  type OpenPluginAppInput,
  type PluginAppActionResponse,
  type PluginAppCatalogResponse,
  type PluginAppConversationRequest,
  type PluginAppRecord,
  type PluginAppResourceNotice,
  type PluginAppResourceWatch,
  type PluginAppResponse,
  type PluginAppRuntimeLease,
  type PluginAppSource,
  type PluginAppSubmissionReceipt,
  type PluginAppToolRequest,
} from "@vykor/protocol"

type RequestOptions = { signal?: AbortSignal }
type PluginAppActionKey = { source: PluginAppSource; requestId: string }

function path(value: PluginAppSource): string {
  const source = parsePluginAppSource(value)
  return `/sessions/${encodeURIComponent(source.sessionId)}/plugin-apps/${encodeURIComponent(source.appId)}`
}
export class PluginAppResource {
  constructor(private readonly transport: HttpTransport) {}
  notifications(
    { watches }: { watches: PluginAppResourceWatch[] },
    { signal }: RequestOptions = {}
  ): AsyncIterable<PluginAppResourceNotice> {
    return streamServerSentEvents(
      async () => {
        const response = await this.transport.requestResponse(
          "/sessions/plugin-app-notifications/stream",
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ watches }),
            signal,
          }
        )
        if (!response.body) throw new Error("plugin_app_notification_stream_unavailable")
        return response.body
      },
      (value) => {
        if (
          !value ||
          typeof value !== "object" ||
          !("runtimeEpoch" in value) ||
          typeof value.runtimeEpoch !== "string" ||
          !("kind" in value)
        )
          throw new Error("plugin_app_notification_invalid")
        if (value.kind === "resync") return { kind: "resync", runtimeEpoch: value.runtimeEpoch }
        if (
          value.kind === "resource-updated" &&
          "appId" in value &&
          typeof value.appId === "string" &&
          "leaseGeneration" in value &&
          typeof value.leaseGeneration === "number" &&
          Number.isSafeInteger(value.leaseGeneration) &&
          "uri" in value &&
          typeof value.uri === "string"
        )
          return {
            kind: "resource-updated",
            runtimeEpoch: value.runtimeEpoch,
            appId: value.appId,
            leaseGeneration: value.leaseGeneration,
            uri: value.uri,
          }
        throw new Error("plugin_app_notification_invalid")
      }
    )
  }
  catalog(
    { sessionId }: { sessionId: string },
    options: RequestOptions = {}
  ): Promise<PluginAppCatalogResponse> {
    return this.transport.request(
      `/sessions/${encodeURIComponent(sessionId)}/plugin-apps/catalog`,
      options
    )
  }
  open(
    { sessionId, ...input }: { sessionId: string } & OpenPluginAppInput,
    options: RequestOptions = {}
  ): Promise<PluginAppResponse & { openedByRequest: boolean }> {
    return this.transport.request(`/sessions/${encodeURIComponent(sessionId)}/plugin-apps/open`, {
      ...options,
      method: "POST",
      body: parseOpenPluginAppInput(input),
    })
  }
  async prepare(
    source: PluginAppSource,
    options: RequestOptions = {}
  ): Promise<PluginAppResponse & { modelReady: boolean }> {
    const response = await this.transport.request<PluginAppResponse & { modelReady: boolean }>(path(source) + "/prepare", {
      ...options,
      method: "POST",
    })
    if (typeof response?.modelReady !== "boolean") throw new Error("plugin_app_model_readiness_missing")
    return response
  }
  openToolResult(
    { sessionId, sourcePartId }: { sessionId: string; sourcePartId: string },
    options: RequestOptions = {}
  ): Promise<PluginAppResponse> {
    return this.transport.request(
      `/sessions/${encodeURIComponent(sessionId)}/plugin-apps/open-tool-result`,
      { ...options, method: "POST", body: { sourcePartId } }
    )
  }
  initialResult(
    { source, lease, sourcePartId }: { source: PluginAppSource; lease: PluginAppRuntimeLease; sourcePartId: string },
    options: RequestOptions = {}
  ): Promise<{
    arguments: Record<string, unknown>
    result: import("@vykor/protocol").McpCallResultData
    dataError?: string
  }> {
    return this.transport.request(path(source) + "/initial-result", {
      ...options,
      method: "POST",
      body: { lease, sourcePartId },
    })
  }
  close(
    { source, ...input }: { source: PluginAppSource } & ClosePluginAppInput,
    options: RequestOptions = {}
  ): Promise<{ app: PluginAppRecord }> {
    return this.transport.request(path(source) + "/close", {
      ...options,
      method: "POST",
      body: parseClosePluginAppInput(input),
    })
  }
  async invoke(
    input: PluginAppToolRequest,
    options: RequestOptions = {}
  ): Promise<PluginAppActionResponse> {
    const body = parsePluginAppToolRequest(input)
    const response = await this.transport.request<PluginAppActionResponse>(
      path(body.source) + "/actions",
      { ...options, method: "POST", body }
    )
    this.checkReceipt(response.receipt, body.source, body.requestId, body.expectedRevision)
    return response
  }
  async getAction(
    { source, requestId }: PluginAppActionKey,
    options: RequestOptions = {}
  ): Promise<PluginAppActionResponse> {
    const result = await this.transport.request<PluginAppActionResponse>(
      path(source) + `/actions/${encodeURIComponent(requestId)}`,
      options
    )
    this.checkReceipt(result.receipt, source, requestId)
    return result
  }
  async cancelAction(
    { source, requestId }: PluginAppActionKey,
    options: RequestOptions = {}
  ): Promise<PluginAppActionResponse> {
    const result = await this.transport.request<PluginAppActionResponse>(
      path(source) + `/actions/${encodeURIComponent(requestId)}/cancel`,
      { ...options, method: "POST" }
    )
    this.checkReceipt(result.receipt, source, requestId)
    return result
  }
  readResource(
    { source, lease, uri }: { source: PluginAppSource; lease?: PluginAppRuntimeLease; uri: string },
    options: RequestOptions = {}
  ): Promise<{ contents: unknown[] }> {
    return this.transport.request(path(source) + "/resources/read", {
      ...options,
      method: "POST",
      body: { ...(lease ? { lease: { ...lease } } : {}), uri },
    })
  }
  listResources(
    { source, lease, cursor }: { source: PluginAppSource; lease?: PluginAppRuntimeLease; cursor?: string },
    options: RequestOptions = {}
  ): Promise<{ resources: unknown[]; nextCursor?: string }> {
    return this.transport.request(path(source) + "/resources/list", {
      ...options,
      method: "POST",
      body: {
        ...(lease ? { lease: { ...lease } } : {}),
        ...(cursor ? { cursor } : {}),
      },
    })
  }
  listResourceTemplates(
    { source, lease, cursor }: { source: PluginAppSource; lease?: PluginAppRuntimeLease; cursor?: string },
    options: RequestOptions = {}
  ): Promise<{ resourceTemplates: unknown[]; nextCursor?: string }> {
    return this.transport.request(path(source) + "/resource-templates/list", {
      ...options,
      method: "POST",
      body: {
        ...(lease ? { lease: { ...lease } } : {}),
        ...(cursor ? { cursor } : {}),
      },
    })
  }
  async submitConversation(
    input: PluginAppConversationRequest,
    options: RequestOptions = {}
  ): Promise<PluginAppSubmissionReceipt> {
    const body = parsePluginAppConversationRequest(input)
    const result = await this.transport.request<{
      receipt: PluginAppSubmissionReceipt
    }>(path(body.source) + "/conversation/submissions", {
      ...options,
      method: "POST",
      body,
    })
    this.checkReceipt(result.receipt, body.source, body.requestId, body.expectedRevision)
    return result.receipt
  }
  async getConversationSubmission(
    { source, requestId }: PluginAppActionKey,
    options: RequestOptions = {}
  ): Promise<PluginAppSubmissionReceipt> {
    const result = await this.transport.request<{
      receipt: PluginAppSubmissionReceipt
    }>(path(source) + `/conversation/submissions/${encodeURIComponent(requestId)}`, options)
    this.checkReceipt(result.receipt, source, requestId)
    return result.receipt
  }
  private checkReceipt(
    receipt: PluginAppActionResponse["receipt"] | PluginAppSubmissionReceipt,
    source: PluginAppSource,
    requestId: string,
    revision?: number
  ) {
    if (
      !receipt ||
      receipt.source?.sessionId !== source.sessionId ||
      receipt.source.appId !== source.appId ||
      receipt.requestId !== requestId ||
      typeof receipt.runId !== "string" ||
      !receipt.runId ||
      !Number.isSafeInteger(receipt.expectedRevision) ||
      receipt.expectedRevision < 0 ||
      (revision !== undefined && receipt.expectedRevision !== revision) ||
      ("acceptedRevision" in receipt &&
        (receipt.acceptedRevision !== receipt.expectedRevision + 1 ||
          !["not_started", "completed", "unknown"].includes(receipt.executionState))) ||
      ("inputId" in receipt && (typeof receipt.inputId !== "string" || !receipt.inputId))
    )
      throw new Error("plugin_app_receipt_mismatch")
  }
}
