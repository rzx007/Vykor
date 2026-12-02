import { useLayoutEffect, useState, useSyncExternalStore } from "react"
import {
  ImagePreviewUnavailableError,
  imagePreviewKey,
  imageSourceAccess,
  readImageSource,
  type ImagePreview,
  type ImageSource,
} from "./image-source"

interface Preview {
  signal: AbortSignal
  result: Promise<ImagePreview>
  getUrl: (preview: ImagePreview) => string
  release: () => void
}

interface Entry {
  controller: AbortController
  result: Promise<ImagePreview>
  references: number
  unsubscribe?: () => void
  url?: string
}

interface ImagePreviewState {
  preview?: ImagePreview
  displayName?: string
  url?: string
  error?: Error
  isCurrent?: () => boolean
}

const entries = new Map<string, Entry>()
const revokedPreview = new ImagePreviewUnavailableError("revoked")
const retryPreview = Symbol("retry image preview")
const noAccessUpdates = () => () => undefined

function discard(key: string, entry: Entry, reason?: typeof retryPreview): void {
  if (entries.get(key) === entry) entries.delete(key)
  entry.unsubscribe?.()
  entry.unsubscribe = undefined
  if (entry.url) URL.revokeObjectURL(entry.url)
  entry.url = undefined
  entry.controller.abort(reason)
}

function retain(key: string, entry: Entry): () => void {
  entry.references++
  let released = false
  return () => {
    if (released) return
    released = true
    if (--entry.references === 0) {
      // A view can release and reacquire the same preview during one React commit.
      queueMicrotask(() => {
        if (entry.references === 0) discard(key, entry)
      })
    }
  }
}

/** The next view can adopt an already authorized read before the card unmounts. */
export function holdChatImagePreview(source: ImageSource): (() => void) | undefined {
  if (imageSourceAccess(source)?.isCurrent(source) === false) return
  const key = imagePreviewKey(source)
  const entry = entries.get(key)
  if (!entry) return
  let release: (() => void) | undefined = retain(key, entry)
  return () => {
    release?.()
    release = undefined
  }
}

function acquireChatImagePreview(source: ImageSource): Preview {
  const key = imagePreviewKey(source)
  const access = imageSourceAccess(source)
  const isCurrent = () => !access || access.isCurrent(source)
  let entry = entries.get(key)
  if (!entry || !isCurrent()) {
    if (entry) discard(key, entry)
    const controller = new AbortController()
    const read = async () => {
      if (!isCurrent()) throw revokedPreview
      const preview = await readImageSource(source, controller.signal)
      controller.signal.throwIfAborted()
      if (!isCurrent()) throw revokedPreview
      return preview
    }
    const created: Entry = {
      controller,
      result: Promise.resolve()
        .then(read)
        .catch((error: unknown) => {
          if (entries.get(key) === created) entries.delete(key)
          throw error
        }),
      references: 0,
    }
    created.unsubscribe = access?.subscribe(() => {
      if (!isCurrent()) discard(key, created)
    })
    entry = created
    entries.set(key, entry)
  }
  const retained = entry
  return {
    signal: retained.controller.signal,
    result: retained.result,
    getUrl: ({ bytes, mediaType }) => {
      retained.controller.signal.throwIfAborted()
      return (retained.url ??= URL.createObjectURL(new Blob([bytes], { type: mediaType })))
    },
    release: retain(key, retained),
  }
}

export function useImagePreview(
  source?: ImageSource,
  { thumbnail = false, scopeId }: { thumbnail?: boolean; scopeId?: string } = {}
): ImagePreviewState & { retry: () => void; retryDecode: (failedUrl: string) => void } {
  const access = source && imageSourceAccess(source)
  const authorized = useSyncExternalStore(
    access?.subscribe ?? noAccessUpdates,
    () => !access || (source !== undefined && access.isCurrent(source)),
    () => !access
  )
  const shared = !!source && (thumbnail || source.kind === "generated" || !!access)
  const key = source && (shared ? imagePreviewKey(source) : source)
  const [attempt, setAttempt] = useState(0)
  const [loaded, setLoaded] = useState<
    ImagePreviewState & {
      key: string | ImageSource
      scopeId?: string
      attempt: number
    }
  >()
  // Take ownership before the utility panel releases its handoff in a passive effect.
  useLayoutEffect(() => {
    let current = true
    const retained = authorized && source && shared ? acquireChatImagePreview(source) : undefined
    queueMicrotask(() => {
      if (current && !retained?.signal.aborted) setLoaded(undefined)
    })
    if (!authorized || !source || key === undefined)
      return () => {
        current = false
      }
    const isCurrent = () =>
      current && !retained?.signal.aborted && (!access || access.isCurrent(source))
    const identity = { key, scopeId, attempt }
    const invalidated = () => {
      if (!current) return
      if (retained?.signal.reason === retryPreview) setAttempt(value => value + 1)
      else setLoaded({ ...identity, error: revokedPreview })
    }
    retained?.signal.addEventListener("abort", invalidated, { once: true })
    void (retained?.result ?? readImageSource(source))
      .then((preview) => {
        if (isCurrent()) {
          setLoaded(
            thumbnail && retained
              ? { ...identity, url: retained.getUrl(preview), displayName: preview.displayName, isCurrent }
              : { ...identity, preview, isCurrent }
          )
        }
      })
      .catch((error: unknown) => {
        if (current && !retained?.signal.aborted) {
          setLoaded({
            ...identity,
            error: error instanceof Error ? error : new Error("无法读取图片。"),
          })
        }
      })
    return () => {
      current = false
      retained?.signal.removeEventListener("abort", invalidated)
      retained?.release()
    }
    // An unchanged source identity keeps the same read across transcript snapshots.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, scopeId, attempt, authorized, shared, thumbnail])
  const retry = () => setAttempt((value) => value + 1)
  const retryDecode = (failedUrl: string) => {
    if (typeof key === "string") {
      const entry = entries.get(key)
      if (entry?.url === failedUrl) {
        // Refresh every consumer of these bytes. A newer cached URL should still be reused.
        discard(key, entry, retryPreview)
        return
      }
    }
    retry()
  }
  const retries = { retry, retryDecode }
  if (!authorized) return { ...retries, error: revokedPreview }
  if (loaded?.key !== key || loaded?.scopeId !== scopeId || loaded?.attempt !== attempt)
    return retries
  return loaded?.isCurrent?.() === false ? { ...retries, error: revokedPreview } : { ...loaded, ...retries }
}
