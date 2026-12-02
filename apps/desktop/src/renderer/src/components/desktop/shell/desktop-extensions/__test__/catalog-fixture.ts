import type { SidebarConnection } from "@renderer/stores/desktop-session/sidebar-query"
import type { DesktopExtensionSnapshot } from "@shared/desktop-extension-types"

export function catalogFixture(read: () => DesktopExtensionSnapshot, readAccessId: string) {
  const watchers = new Set<ReadableStreamDefaultController<{ revision: number }>>()
  const lifetime = new AbortController()
  const connection = {
    readAccessId,
    signal: lifetime.signal,
    desktopExtensions: {
      async catalog() {
        const { revision, entries, settingsByPlugin } = read()
        return { revision, contributions: entries.map(({ sourceKey: _sourceKey, ...entry }) => entry), settingsByPlugin }
      },
      async *subscribe({ signal }: { signal?: AbortSignal } = {}) {
        let streamController!: ReadableStreamDefaultController<{ revision: number }>
        const stream = new ReadableStream<{ revision: number }>({ start(controller) {
          streamController = controller
          watchers.add(controller)
          controller.enqueue({ revision: read().revision })
        } })
        const reader = stream.getReader()
        const close = () => { void reader.cancel() }
        signal?.addEventListener("abort", close, { once: true })
        try {
          while (!signal?.aborted) {
            const result = await reader.read()
            if (result.done) return
            yield result.value
          }
        } finally {
          watchers.delete(streamController)
          signal?.removeEventListener("abort", close)
          reader.releaseLock()
        }
      },
    },
  } satisfies Pick<SidebarConnection, "readAccessId" | "signal" | "desktopExtensions">
  return {
    connection,
    publish() { for (const watcher of watchers) watcher.enqueue({ revision: read().revision }) },
    close() { lifetime.abort() },
  }
}
