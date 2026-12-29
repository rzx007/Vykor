import type {
  MarketplaceAddSourceRequest, MarketplaceCancelRequest, MarketplaceCancelResponse, MarketplaceCatalog,
  MarketplaceCatalogRequest, MarketplaceInstallRequest, MarketplaceOperation, MarketplacePreview,
  MarketplacePreviewRequest, MarketplaceSourceEnabledRequest, MarketplaceSourcesResponse,
  PluginArchivePreview, PluginGitPreview, PluginInfo, ReloadPluginsResponse,
} from "@vykor/protocol";
import type { HttpTransport } from "../../transport/http-transport.js";

export class PluginResource {
  constructor(private readonly transport: HttpTransport) {}

  /** `GET /plugins?cwd=` */
  async list(options: { cwd: string; signal?: AbortSignal }): Promise<{
    plugins: PluginInfo[];
    warnings: string[];
  }> {
    const { signal, ...query } = options;
    return await this.transport.request<{ plugins: PluginInfo[]; warnings: string[] }>(
      this.transport.path("/plugins", query),
      { signal },
    );
  }

  /** `POST /plugins/:id/enable` */
  async enable(
    id: string,
    input: { cwd: string },
    options: { signal?: AbortSignal } = {},
  ): Promise<{ message: string }> {
    return await this.transport.request<{ message: string }>(
      `/plugins/${encodeURIComponent(id)}/enable`,
      { method: "POST", body: input, signal: options.signal },
    );
  }

  /** `POST /plugins/:id/disable` */
  async disable(
    id: string,
    input: { cwd: string },
    options: { signal?: AbortSignal } = {},
  ): Promise<{ message: string }> {
    return await this.transport.request<{ message: string }>(
      `/plugins/${encodeURIComponent(id)}/disable`,
      { method: "POST", body: input, signal: options.signal },
    );
  }

  /** Preview a trusted local directory on the daemon before granting permissions. */
  async previewLocal(input: { cwd: string; sourcePath: string }, options: { signal?: AbortSignal } = {}) {
    return await this.transport.request<{
      identity: PluginArchivePreview["identity"]; sourceDigest: string; requestedPermissions: string[]; replacementRequired?: boolean;
    }>("/plugins/preview-local", { method: "POST", body: input, signal: options.signal });
  }

  /** `POST /plugins/install-local` 或 `/plugins/link-local` */
  async installLocal(
    input: { cwd: string; sourcePath: string; scope: "user"; approvedPermissions: string[]; expectedSourceDigest?: string; allowSourceChange?: boolean; link?: boolean },
    options: { signal?: AbortSignal } = {},
  ): Promise<{ message: string }> {
    return await this.transport.request<{ message: string }>(
      input.link ? "/plugins/link-local" : "/plugins/install-local",
      { method: "POST", body: input, signal: options.signal },
    );
  }

  /** `DELETE /plugins/:id` */
  async uninstall(
    id: string,
    input: { cwd: string },
    options: { signal?: AbortSignal } = {},
  ): Promise<{ message: string }> {
    return await this.transport.request<{ message: string }>(
      `/plugins/${encodeURIComponent(id)}`,
      { method: "DELETE", body: input, signal: options.signal },
    );
  }

  /** `POST /plugins/reload` */
  async reload(
    input: { cwd: string },
    options: { signal?: AbortSignal } = {},
  ): Promise<ReloadPluginsResponse> {
    return await this.transport.request<ReloadPluginsResponse>(
      "/plugins/reload",
      {
        method: "POST",
        body: input,
        signal: options.signal,
      },
    );
  }

  /** `POST /plugins/archive/preview` */
  async previewArchive(
    { cwd, archive }: { cwd: string; archive: File },
    options: { signal?: AbortSignal } = {},
  ): Promise<PluginArchivePreview> {
    return this.uploadArchive("/plugins/archive/preview", archive, { cwd }, options.signal);
  }

  /** `POST /plugins/archive/install` */
  async installArchive(
    { archive, ...approval }: {
      cwd: string;
      archive: File;
      expectedArchiveDigest: string;
      approvedPermissions: string[];
      allowSourceChange?: boolean;
    },
    options: { signal?: AbortSignal } = {},
  ): Promise<{ message: string }> {
    return this.uploadArchive("/plugins/archive/install", archive, approval, options.signal);
  }

  private async uploadArchive<T>(path: string, archive: File, metadata: object, signal?: AbortSignal): Promise<T> {
    const body = new FormData();
    body.set("metadata", JSON.stringify(metadata));
    body.set("archive", archive);
    const response = await this.transport.requestResponse(path, {
      method: "POST",
      body,
      signal,
    });
    return await response.json() as T;
  }

  /** `POST /plugins/git/preview` */
  async previewGit(
    input: { cwd: string; url: string; ref?: string },
    options: { signal?: AbortSignal } = {},
  ): Promise<PluginGitPreview> {
    return await this.transport.request<PluginGitPreview>("/plugins/git/preview", {
      method: "POST",
      body: input,
      signal: options.signal,
    });
  }

  /** `POST /plugins/git/install` */
  async installGit(
    input: {
      cwd: string;
      url: string;
      ref?: string;
      expectedSourceDigest: string;
      approvedPermissions: string[];
      allowSourceChange?: boolean;
    },
    options: { signal?: AbortSignal } = {},
  ): Promise<{ message: string }> {
    return await this.transport.request<{ message: string }>("/plugins/git/install", {
      method: "POST",
      body: input,
      signal: options.signal,
    });
  }

  marketplaceCatalog(
    { cwd, refresh }: MarketplaceCatalogRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<MarketplaceCatalog> {
    return this.transport.request("/plugins/marketplace/catalog", {
      query: { cwd, refresh }, signal: options.signal,
    });
  }

  marketplaceAddSource(input: MarketplaceAddSourceRequest, options: { signal?: AbortSignal } = {}): Promise<MarketplaceSourcesResponse> {
    return this.transport.request("/plugins/marketplace/sources", {
      method: "POST", body: input, signal: options.signal,
    });
  }

  marketplacePreview(input: MarketplacePreviewRequest, options: { signal?: AbortSignal } = {}): Promise<MarketplacePreview> {
    return this.transport.request("/plugins/marketplace/preview", {
      method: "POST", body: input, signal: options.signal,
    });
  }

  marketplaceCancel(input: MarketplaceCancelRequest, options: { signal?: AbortSignal } = {}): Promise<MarketplaceCancelResponse> {
    return this.transport.request("/plugins/marketplace/cancel", {
      method: "POST", body: input, signal: options.signal,
    });
  }

  marketplaceInstall(input: MarketplaceInstallRequest, options: { signal?: AbortSignal } = {}): Promise<MarketplaceOperation> {
    return this.transport.request("/plugins/marketplace/install", {
      method: "POST", body: input, signal: options.signal,
    });
  }

  marketplaceSetSourceEnabled(
    sourceId: string,
    input: MarketplaceSourceEnabledRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<MarketplaceSourcesResponse> {
    return this.transport.request(`/plugins/marketplace/sources/${encodeURIComponent(sourceId)}`, {
      method: "PATCH", body: input, signal: options.signal,
    });
  }

  marketplaceRemoveSource(sourceId: string, options: { signal?: AbortSignal } = {}): Promise<MarketplaceSourcesResponse> {
    return this.transport.request(`/plugins/marketplace/sources/${encodeURIComponent(sourceId)}`, {
      method: "DELETE", signal: options.signal,
    });
  }

  marketplaceOperation(operationId: string, options: { signal?: AbortSignal } = {}): Promise<MarketplaceOperation> {
    return this.transport.request(`/plugins/marketplace/operations/${encodeURIComponent(operationId)}`, {
      signal: options.signal,
    });
  }
}
