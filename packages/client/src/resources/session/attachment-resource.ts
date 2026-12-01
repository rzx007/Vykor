import type { AttachmentAssetRecord } from "@vykor/protocol";
import { ORDINARY_PROMPT_FEATURE, parseAttachmentAssetRecord } from "@vykor/protocol";
import type { HttpTransport } from "../../transport/http-transport.js";
import { attachmentRangeHeader, VykorApiError } from "../../transport/http-transport.js";
import type { AgentSessionViewTarget } from "./session-read-resource.js";
import type {
  DownloadAttachmentOptions,
  UploadAttachmentInput,
} from "../../types/index.js";

type ScopedAttachment = { assetID: string; sessionID?: string; agent?: AgentSessionViewTarget };

export class AttachmentResource {
  constructor(private readonly transport: HttpTransport) {}

  /** `POST /attachments` — upload bytes without JSON or multipart buffering. */
  async upload(input: UploadAttachmentInput): Promise<AttachmentAssetRecord> {
    return this.uploadTo("/attachments", input, input.signal);
  }

  /** Store bytes as an upload draft belonging to the current ordinary credential. */
  async uploadDraft({ draftID, ...input }: Omit<UploadAttachmentInput, "signal"> & { draftID: string },
    options: { signal?: AbortSignal } = {}): Promise<AttachmentAssetRecord> {
    await this.requireScopedAttachments(options.signal);
    return this.uploadTo(`/attachments/drafts/${encodeURIComponent(draftID)}`, input, options.signal);
  }

  private async uploadTo(path: string, input: UploadAttachmentInput, signal?: AbortSignal): Promise<AttachmentAssetRecord> {
    const headers: Record<string, string> = {};
    headers["x-vykor-filename"] = encodeURIComponent(input.displayName);
    if (input.mediaType) headers["content-type"] = input.mediaType;
    const response = await this.transport.requestResponse(path, {
      method: "POST",
      headers,
      body: input.body as RequestInit["body"],
      signal,
    });
    return parseAttachmentAssetRecord(await response.json());
  }

  async getScoped({ assetID, sessionID, agent }: ScopedAttachment, options: { signal?: AbortSignal } = {}): Promise<AttachmentAssetRecord> {
    await this.requireScopedAttachments(options.signal);
    const value = await this.transport.request<unknown>(attachmentScopePath(assetID, sessionID), {
      ...options, query: agent && { agentParentId: agent.parentSessionID, agentTaskId: agent.taskID },
    });
    return parseAttachmentAssetRecord(value);
  }

  async downloadScoped({ assetID, sessionID, agent }: ScopedAttachment, options: DownloadAttachmentOptions = {}): Promise<Response> {
    await this.requireScopedAttachments(options.signal);
    const range = attachmentRangeHeader(options.range);
    return this.transport.requestResponse(`${attachmentScopePath(assetID, sessionID)}/content`, {
      signal: options.signal, headers: range ? { range } : {},
      query: agent && { agentParentId: agent.parentSessionID, agentTaskId: agent.taskID },
    });
  }

  async discardDraft({ assetID }: { assetID: string }, options: { signal?: AbortSignal } = {}): Promise<AttachmentAssetRecord> {
    await this.requireScopedAttachments(options.signal);
    const value = await this.transport.request<unknown>(`${attachmentScopePath(assetID)}/discard`, { ...options, method: "POST" });
    return parseAttachmentAssetRecord(value);
  }

  private async requireScopedAttachments(signal?: AbortSignal): Promise<void> {
    const capabilities = await this.transport.ensureProtocol(signal);
    if ((capabilities.features[ORDINARY_PROMPT_FEATURE] ?? 0) < 2)
      throw new VykorApiError("当前 daemon 版本不支持限权附件。请更新 daemon。", 426, null);
  }

  async get(
    id: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<AttachmentAssetRecord> {
    const value = await this.transport.request<unknown>(
      `/attachments/${encodeURIComponent(id)}`,
      { signal: options.signal },
    );
    return parseAttachmentAssetRecord(value);
  }

  /** Returns the raw response so callers can consume the body as a stream. */
  async download(
    id: string,
    options: DownloadAttachmentOptions = {},
  ): Promise<Response> {
    const range = attachmentRangeHeader(options.range);
    const headers: Record<string, string> = {};
    if (range) headers.range = range;
    return await this.transport.requestResponse(
      `/attachments/${encodeURIComponent(id)}/content`,
      { method: "GET", headers, signal: options.signal },
    );
  }

  async delete(
    id: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<AttachmentAssetRecord> {
    const value = await this.transport.request<unknown>(
      `/attachments/${encodeURIComponent(id)}`,
      { method: "DELETE", signal: options.signal },
    );
    return parseAttachmentAssetRecord(value);
  }
}

function attachmentScopePath(assetID: string, sessionID?: string): string {
  const root = sessionID === undefined ? "/attachments/drafts/assets" : `/sessions/${encodeURIComponent(sessionID)}/attachments`;
  return `${root}/${encodeURIComponent(assetID)}`;
}
