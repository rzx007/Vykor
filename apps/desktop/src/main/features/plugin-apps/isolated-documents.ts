import { createHash, randomUUID } from "node:crypto"
import type { IsolatedDocumentRequest } from "@main/core/services/document-security"

const ISOLATED_DOCUMENT_DOCUMENT_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; font-src data:; media-src 'none'; frame-src 'none'; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"
const ISOLATED_DOCUMENT_PERMISSIONS_POLICY =
  "camera=(), microphone=(), geolocation=(), clipboard-read=(), clipboard-write=(), fullscreen=()"

export const DESKTOP_EXTENSION_SCHEME = "vykor-desktop-extension"
export const PLUGIN_APP_SCHEME = "vykor-plugin-app"
export interface IsolatedDocumentInput {
  ownerId: number
  connection: object
  html: string
  sha256: string
  allowLocalDownloads?: boolean
}

export class WindowDocumentBudget {
  private readonly counts = new Map<number, number>()
  acquire(owner: number): void {
    const count = this.counts.get(owner) ?? 0
    if (count >= 8) throw new Error("plugin_app_capacity_reached")
    this.counts.set(owner, count + 1)
  }
  release(owner: number): void {
    const count = this.counts.get(owner) ?? 0
    if (count <= 1) this.counts.delete(owner)
    else this.counts.set(owner, count - 1)
  }
}

export class IsolatedDocumentStore<T extends IsolatedDocumentInput = IsolatedDocumentInput> {
  protected readonly documents = new Map<
    string,
    T & { url: string; mountId: string; phase: "registered" | "authorized" | "served" }
  >()
  private readonly frames = new Map<string, string>()
  constructor(
    readonly scheme: string,
    private readonly budget: WindowDocumentBudget,
    private readonly onRevoke: (mountId: string, ownerId: number) => void = () => {}
  ) {}

  register(input: T): { mountId: string; url: string } {
    if (
      Buffer.byteLength(input.html) > 16 * 1024 * 1024 ||
      createHash("sha256").update(input.html).digest("hex") !== input.sha256
    )
      throw new Error("plugin_app_invalid_document")
    const mountId = randomUUID(),
      url = `${this.scheme}://frame/${mountId}`
    this.budget.acquire(input.ownerId)
    this.documents.set(mountId, { ...input, mountId, url, phase: "registered" })
    return { mountId, url }
  }

  authorizeRequest(request: IsolatedDocumentRequest): boolean {
    const doc = this.byUrl(request.url)
    if (
      !doc ||
      doc.phase !== "registered" ||
      doc.ownerId !== request.ownerId ||
      request.method !== "GET" ||
      request.resourceType !== "subFrame" ||
      !Number.isSafeInteger(request.frameTreeNodeId) ||
      request.frameTreeNodeId! < 1 ||
      request.parentFrameTreeNodeId === undefined ||
      request.parentFrameTreeNodeId !== request.mainFrameTreeNodeId ||
      this.isPluginFrame(doc.ownerId, request.frameTreeNodeId!)
    )
      return false
    doc.phase = "authorized"
    this.frames.set(`${doc.ownerId}:${request.frameTreeNodeId}`, doc.mountId)
    return true
  }

  respond(request: Request): Response {
    const doc = this.byUrl(request.url)
    if (!doc || doc.phase !== "authorized" || request.method !== "GET")
      return new Response(null, { status: 404 })
    doc.phase = "served"
    return new Response(this.renderHtml(doc.html), {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": doc.allowLocalDownloads && this.scheme === DESKTOP_EXTENSION_SCHEME
          ? ISOLATED_DOCUMENT_DOCUMENT_CSP.replace("connect-src 'none'", "connect-src blob: data:")
          : ISOLATED_DOCUMENT_DOCUMENT_CSP,
        "Permissions-Policy":
          ISOLATED_DOCUMENT_PERMISSIONS_POLICY +
          ", usb=(), serial=(), hid=(), midi=(), bluetooth=(), accelerometer=(), gyroscope=(), magnetometer=(), display-capture=(), xr-spatial-tracking=()",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
      },
    })
  }

  protected renderHtml(html: string): string {
    return html
  }

  owns(mountId: string, ownerId: number, connection?: object, served = false): boolean {
    const doc = this.documents.get(mountId)
    return (
      !!doc &&
      doc.ownerId === ownerId &&
      (!connection || doc.connection === connection) &&
      (!served || doc.phase === "served")
    )
  }
  rebind(mountId: string, previous: object, next: object): void {
    const doc = this.documents.get(mountId)
    if (!doc || doc.connection !== previous) throw new Error("plugin_app_mount_closed")
    doc.connection = next
  }

  isPluginFrame(ownerId: number, frameId: number): boolean {
    return this.frames.has(`${ownerId}:${frameId}`)
  }
  allowNavigation(ownerId: number, frameId: number, url: string, isMainFrame: boolean): boolean {
    if (isMainFrame) return !url.startsWith(this.scheme + ":")
    const id = this.frames.get(`${ownerId}:${frameId}`)
    if (id) {
      const doc = this.documents.get(id)
      return !!doc && doc.phase === "served" && url.startsWith(doc.url + "#")
    }
    if (!url.startsWith(this.scheme + ":")) return true
    const doc = this.byUrl(url)
    return !!doc && doc.ownerId === ownerId && doc.phase === "registered"
  }
  pruneFrames(ownerId: number, liveIds: number[]): void {
    const live = new Set(liveIds.map((id) => `${ownerId}:${id}`))
    for (const [key, id] of this.frames)
      if (key.startsWith(`${ownerId}:`) && !live.has(key)) {
        this.revoke(id)
        this.frames.delete(key)
      }
  }
  revoke(mountId: string, notify = true): void {
    const doc = this.documents.get(mountId)
    if (doc) {
      this.documents.delete(mountId)
      this.budget.release(doc.ownerId)
      if (notify) this.onRevoke(mountId, doc.ownerId)
    }
  }
  revokeOwner(ownerId: number): void {
    for (const doc of this.documents.values()) if (doc.ownerId === ownerId) this.revoke(doc.mountId)
  }
  clear(notify = true): void {
    for (const doc of this.documents.values()) this.revoke(doc.mountId, notify)
  }
  private byUrl(url: string) {
    const doc = this.documents.get(url.slice((this.scheme + "://frame/").length))
    return doc?.url === url ? doc : undefined
  }
}
