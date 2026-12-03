import type { PermissionRequestRecord, SavedApprovalSummary } from "@vykor/protocol";
import type { HttpTransport } from "../../transport/http-transport.js";
import type {
  ListPermissionsOptions,
  ReplyPermissionInput,
} from "../../types/index.js";

export class PermissionResource {
  constructor(private readonly transport: HttpTransport) {}

  async listApprovalSummaries(options: { signal?: AbortSignal } = {}): Promise<SavedApprovalSummary[]> {
    const { approvals } = await this.transport.request<{ approvals: SavedApprovalSummary[] }>("/permissions/approvals/summary", options);
    return approvals;
  }

  revokeSavedApproval(requestId: string, options: { signal?: AbortSignal } = {}): Promise<{ revoked: true }> {
    return this.transport.request(`/permissions/approvals/${encodeURIComponent(requestId)}/revoke`, { ...options, method: "POST" });
  }

  async listApprovals(): Promise<PermissionRequestRecord[]> {
    const response = await this.transport.request<{ requests: PermissionRequestRecord[] }>("/permissions/approvals");
    return response.requests;
  }

  async revokeApproval(requestId: string): Promise<PermissionRequestRecord> {
    const response = await this.transport.request<{ request: PermissionRequestRecord }>(
      `/permissions/${encodeURIComponent(requestId)}/revoke`, { method: "POST" });
    return response.request;
  }

  /** `GET /permissions` */
  async list(
    options: ListPermissionsOptions & { signal?: AbortSignal } = {},
  ): Promise<PermissionRequestRecord[]> {
    const { signal, ...query } = options;
    const response = await this.transport.request<{
      requests: PermissionRequestRecord[];
    }>(this.transport.path("/permissions", query), { signal });
    return response.requests;
  }

  /** `POST /permissions/:id/reply` — 批准/拒绝工具权限请求。 */
  async reply(
    requestId: string,
    input: ReplyPermissionInput,
    options: { signal?: AbortSignal } = {},
  ): Promise<PermissionRequestRecord> {
    const response = await this.transport.request<{ request: PermissionRequestRecord }>(
      `/permissions/${encodeURIComponent(requestId)}/reply`,
      {
        method: "POST",
        body: input,
        signal: options.signal,
      },
    );
    return response.request;
  }
}
