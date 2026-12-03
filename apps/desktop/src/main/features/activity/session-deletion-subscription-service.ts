import type { WebContents } from "electron"
import { syncEvents, type SyncEventUpdate } from "@rzx/client"
import { pumpSubscription } from "../session/session-subscription-pump"

type ActivityClient = Parameters<typeof syncEvents>[0]
type CreateIterator = (client: ActivityClient, signal: AbortSignal) => AsyncIterator<SyncEventUpdate>
interface Subscription {
  client: ActivityClient
  document?: AbortSignal
  webContents: WebContents
  close: () => void
  ready: Promise<void>
}

const defaultIterator: CreateIterator = (client, signal) =>
  syncEvents(client, {
    signal,
    partView: "summary",
    globalReducer: (state, event) => ({ ...state, lastSeq: event.seq }),
  })[Symbol.asyncIterator]()

/** Native session references must be revoked even when the renderer activity page is closed. */
export class SessionDeletionSubscriptionService {
  private readonly owners = new Map<number, Subscription>()

  constructor(
    private readonly createIterator: CreateIterator = defaultIterator,
    private readonly onSessionsDeleted: (ownerId: number, sessionIds: readonly string[]) => void = () => {},
  ) {}

  open(client: ActivityClient, webContents: WebContents, document?: AbortSignal): Promise<void> {
    if (document?.aborted) return Promise.reject(document.reason)
    const { id } = webContents
    const existing = this.owners.get(id)
    if (existing?.client === client && existing.document === document) return existing.ready
    existing?.close()
    const controller = new AbortController()
    const { promise: ready, resolve, reject } = Promise.withResolvers<void>()
    const close = () => {
      this.owners.delete(id)
      webContents.removeListener("destroyed", close)
      document?.removeEventListener("abort", close)
      controller.abort()
      reject(new Error("Session deletion subscription closed"))
    }
    const subscription = { client, document, webContents, close, ready }
    this.owners.set(id, subscription)
    webContents.once("destroyed", close)
    document?.addEventListener("abort", close, { once: true })
    let cursor = 0
    void pumpSubscription<SyncEventUpdate>({
      createIterator: () => this.createIterator(client, controller.signal),
      isActive: () => !controller.signal.aborted && this.owners.get(id) === subscription,
      onUpdate: ({ source, event }) => {
        if (source === "snapshot") resolve()
        if (!event || event.seq <= cursor) return
        cursor = event.seq
        if (event.type !== "session.deleted" || !Array.isArray(event.payload.sessionIds)) return
        const ids = event.payload.sessionIds.filter((value): value is string => typeof value === "string")
        if (ids.length) this.onSessionsDeleted(id, ids)
      },
    })
    return ready
  }

  clearAll(): void {
    for (const subscription of this.owners.values()) subscription.close()
  }

  async replaceClient(client: ActivityClient): Promise<void> {
    const owners = [...this.owners.values()]
    this.clearAll()
    await Promise.all(owners.map(async ({ webContents, document }) => {
      if (webContents.isDestroyed() || document?.aborted) return
      try {
        await this.open(client, webContents, document)
      } catch (error) {
        if (!document?.aborted && !webContents.isDestroyed()) throw error
      }
    }))
  }
}
