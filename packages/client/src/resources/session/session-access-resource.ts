import type { SessionAccessGrant, SessionAccessInput } from "@vykor/protocol";
import type { HttpTransport } from "../../transport/http-transport.js";

type RequestOptions = { signal?: AbortSignal };

export class SessionAccessResource {
  constructor(private readonly transport: HttpTransport) {}

  async check(options: RequestOptions = {}): Promise<void> {
    await this.transport.requestResponse("/session-access", { signal: options.signal });
  }

  issue(input: SessionAccessInput, options: RequestOptions = {}): Promise<SessionAccessGrant> {
    return this.transport.request("/session-access", { method: "POST", body: input, signal: options.signal });
  }

  async revoke({ id }: { id: string }, options: RequestOptions = {}): Promise<void> {
    await this.transport.requestResponse(`/session-access/${encodeURIComponent(id)}`, {
      method: "DELETE", signal: options.signal,
    });
  }

  async closeClient({ id }: { id: string }, options: RequestOptions = {}): Promise<void> {
    await this.transport.requestResponse(`/session-access/clients/${encodeURIComponent(id)}`, {
      method: "DELETE", signal: options.signal,
    });
  }
}
