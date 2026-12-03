import {
  DESKTOP_EXTENSION_READ_FEATURE,
  DESKTOP_CATALOG_VERSION,
  ProtocolDataError,
  type ApprovedDesktopCatalog,
  type ApprovedDesktopResourceRequest,
  type DesktopResourceResponse,
} from "@vykor/protocol";
import { VykorApiError, responseField, type HttpTransport } from "../../transport/http-transport.js";
import type { SseTransport } from "../../transport/sse-transport.js";

type RequestOptions = { signal?: AbortSignal };

/** A catalog belongs to one authenticated connection and one installation revision. */
export class DesktopExtensionResource {
  constructor(
    private readonly transport: HttpTransport,
    private readonly sse: SseTransport,
  ) {}

  async catalog(options: RequestOptions = {}): Promise<ApprovedDesktopCatalog> {
    await this.requireFeature(options.signal);
    const { catalogVersion, revision, contributions, settingsByPlugin } = await this.transport.request<ApprovedDesktopCatalog & { catalogVersion?: number }>(
      "/plugins/desktop", { ...options, query: { catalogVersion: DESKTOP_CATALOG_VERSION } },
    );
    if (catalogVersion !== DESKTOP_CATALOG_VERSION)
      throw new ProtocolDataError("Incompatible desktop catalog version; update the client and daemon together", "catalogVersion");
    return { revision: readRevision({ revision }).revision, contributions, settingsByPlugin };
  }

  async readResource(
    { pluginId, resourceId, ...query }: ApprovedDesktopResourceRequest,
    options: RequestOptions = {},
  ) {
    await this.requireFeature(options.signal);
    const { bytesBase64, ...descriptor } = await this.transport.request<DesktopResourceResponse>(
      `/plugins/${encodeURIComponent(pluginId)}/desktop/resources/${encodeURIComponent(resourceId)}`,
      { ...options, query },
    );
    if (typeof bytesBase64 !== "string") throw new ProtocolDataError("Invalid desktop resource bytes");
    return { ...descriptor, bytes: Uint8Array.from(atob(bytesBase64), character => character.charCodeAt(0)) };
  }

  /** First yields the current revision. EOF or an error invalidates the connection's catalog. */
  async *subscribe(options: RequestOptions = {}): AsyncIterable<{ revision: number }> {
    await this.requireFeature(options.signal);
    yield* this.sse.stream(this.transport.resolveUrl("/plugins/desktop/revisions"), {
      signal: options.signal, decode: readRevision, idleTimeoutMs: 35_000,
    });
  }

  private async requireFeature(signal?: AbortSignal): Promise<void> {
    const capabilities = await this.transport.ensureProtocol(signal);
    if (!capabilities.features[DESKTOP_EXTENSION_READ_FEATURE])
      throw new VykorApiError("Daemon does not support scoped desktop extensions", 501, {});
  }
}

function readRevision(value: unknown): { revision: number } {
  const revision = responseField(value, "revision");
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0)
    throw new ProtocolDataError("Invalid desktop catalog revision", "revision");
  return { revision };
}
