import type { HttpTransport } from "@rzx/client";
import { SESSION_ACCESS_FEATURE, type SessionAccessGrant, type SessionAccessInput } from "@vykor/protocol";

export class SessionAccessResource {
  constructor(private readonly transport: HttpTransport) {}

  async issue(input: SessionAccessInput, signal?: AbortSignal): Promise<SessionAccessGrant> {
    const capabilities = await this.transport.ensureProtocol(signal);
    if ((capabilities.features[SESSION_ACCESS_FEATURE] ?? 0) < 1)
      throw new Error("当前 daemon 版本不支持限权会话查询。请更新 daemon。");
    return this.transport.request("/session-access", { method: "POST", body: input, signal });
  }

  async revoke(id: string, signal?: AbortSignal): Promise<void> {
    await this.transport.requestResponse(`/session-access/${encodeURIComponent(id)}`, { method: "DELETE", signal });
  }

  async closeDocument(id: string, signal?: AbortSignal): Promise<void> {
    await this.transport.requestResponse(`/session-access/documents/${encodeURIComponent(id)}`, { method: "DELETE", signal });
  }
}
