import type { SidebarConnection } from "@renderer/stores/desktop-session/sidebar-query"
import type { AttachmentSource } from "./image-source"

export type AttachmentRead = { connection: SidebarConnection; signal: AbortSignal }

/** Every step uses the captured credential; late responses cannot cross a connection change. */
export async function readAttachmentBytes(
  source: AttachmentSource,
  maximum: number,
  { signal, allowEmpty = false }: { signal?: AbortSignal; allowEmpty?: boolean } = {}
) {
  const read = source.access?.attachmentRead
  const current = () => source.access?.isCurrent(source) !== false
  if (!read || !current()) throw new Error("附件所属会话已失效。")
  const active = AbortSignal.any([read.connection.signal, read.signal, ...(signal ? [signal] : [])])
  const check = () => {
    active.throwIfAborted()
    if (!current()) throw new Error("附件所属会话已失效。")
  }
  check()
  const target = { assetID: source.assetId,
    ...(source.sessionId ? { sessionID: source.sessionId } : {}),
    ...(source.access?.agent ? { agent: source.access.agent } : {}),
  }
  const asset = await read.connection.attachments.getScoped(target, { signal: active })
  check()
  if (asset.id !== source.assetId || asset.status !== "ready" || typeof asset.sizeBytes !== "number" || !Number.isSafeInteger(asset.sizeBytes) || asset.sizeBytes < (allowEmpty ? 0 : 1))
    throw new Error("附件来源无效。")
  if (asset.sizeBytes > maximum) throw new RangeError("附件超过预览大小限制。")
  const response = await read.connection.attachments.downloadScoped(target, { signal: active })
  if (active.aborted || !current()) void response.body?.cancel().catch(() => undefined)
  check()
  const length = response.headers.get("content-length")
  if (length && (!/^\d+$/.test(length) || Number(length) !== asset.sizeBytes)) {
    void response.body?.cancel()
    throw new Error("附件内容大小与记录不符。")
  }
  if (!response.body) {
    if (asset.sizeBytes === 0) return { asset, bytes: new ArrayBuffer(0) }
    throw new Error("附件内容为空。")
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  const cancel = () => { void reader.cancel().catch(() => undefined) }
  active.addEventListener("abort", cancel, { once: true })
  try {
    while (true) {
      check()
      const { done, value } = await reader.read()
      check()
      if (done) break
      total += value.byteLength
      if (total > maximum || total > asset.sizeBytes) throw new RangeError("附件超过预览大小限制。")
      chunks.push(value)
    }
    if (total !== asset.sizeBytes) throw new Error("附件内容不完整。")
    const bytes = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
    check()
    return { asset, bytes: bytes.buffer }
  } finally {
    active.removeEventListener("abort", cancel)
    void reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}
