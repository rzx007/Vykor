/* eslint-disable react-refresh/only-export-components */
import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  type ReactNode,
} from "react"
import {
  imageSourceAccess,
  imageSourceKey,
  makeGeneratedImageSource,
  readImagePartRevision,
  type ConversationImageAccess,
  type ConversationImageScopes,
  type ImageGallery,
  type ImageSource,
} from "./image-source"
import type { SessionReadAccess } from "@renderer/stores/desktop-session/session-observation"
import { isSupersededModelPart } from "@rzx/client"
import type { DesktopSessionPart } from "@shared/session-types"

type ImageViewerContextValue = { openImage: (source: ImageSource, gallery?: ImageGallery) => void }
const ImageViewerContext = createContext<ImageViewerContextValue | null>(null)
export const useImageViewer = () => useContext(ImageViewerContext)
const ConversationImageAccessContext = createContext<ConversationImageScopes | undefined>(undefined)
export const useConversationImageAccess = (kind: keyof ConversationImageScopes) =>
  useContext(ConversationImageAccessContext)?.[kind]
let lastImageScopeId = 0

function indexConversationImages(sessionId: string | undefined, parts: readonly DesktopSessionPart[]) {
  const attachments = new Set<string>()
  const generated = new Map<string, DesktopSessionPart>()
  const readParts = new Map<string, DesktopSessionPart>()
  for (const part of parts) {
    if (part.sessionId !== sessionId || part.status !== "completed") continue
    if (part.type === "attachment" && !isSupersededModelPart(part)) attachments.add(part.assetId)
    else if (part.metadata.generatedImage === true) generated.set(part.id, part)
    if ((part.type === "tool" || part.type === "tool_result") && part.toolName === "Read" &&
        !part.isError && !isSupersededModelPart(part))
      readParts.set(part.id, part)
  }
  return { attachments, generated, readParts }
}

export function useConversationImageScope(
  sessionId: string | undefined,
  parts: readonly DesktopSessionPart[],
  guard?: () => boolean,
  ordinary?: SessionReadAccess | null
): ConversationImageScopes | undefined {
  const images = useMemo(() => indexConversationImages(sessionId, parts), [sessionId, parts])
  const access = useImageScope(sessionId, images, guard, ordinary)
  return useMemo(() => access && { attachment: access, generated: access, toolRead: access }, [access])
}

function useImageScope(
  sessionId: string | undefined,
  images: ReturnType<typeof indexConversationImages>,
  guard: (() => boolean) | undefined,
  ordinary: SessionReadAccess | null | undefined,
): ConversationImageAccess | undefined {
  const scope = useMemo(() => {
    if (!sessionId) return undefined
    const listeners = new Set<() => void>()
    const state = {
      mounted: false,
      images: undefined as typeof images | undefined,
      guard: undefined as (() => boolean) | undefined,
    }
    const notify = () => {
      for (const listener of listeners) listener()
    }
    const access: ConversationImageAccess = {
      id: String(++lastImageScopeId),
      sessionId,
      sessionRead: ordinary,
      attachmentRead: ordinary ?? undefined,
      agent: ordinary?.agent,
      sideChatParentId: ordinary?.sideChatParentId,
      isCurrent: (source) => {
        if (!state.mounted || !state.images || state.guard?.() === false) return false
        if (ordinary?.sessionID !== sessionId || ordinary.signal.aborted || ordinary.connection.signal.aborted) return false
        if (source.kind === "attachment") {
          return source.sessionId === sessionId && state.images.attachments.has(source.assetId)
        }
        if (source.kind === "tool-read") {
          const part = state.images.readParts.get(source.partId)
          return source.sessionId === sessionId &&
            part?.messageId === source.messageId && readImagePartRevision(part) === source.partRevision
        }
        if (source.kind !== "generated" || source.sessionId !== sessionId) return false
        const part = state.images.generated.get(source.partId)
        const verified = part && makeGeneratedImageSource(part)
        return (
          !!verified &&
          verified.messageId === source.messageId &&
          verified.sizeBytes === source.sizeBytes
        )
      },
      subscribe(listener) {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
    }
    return {
      access,
      attach() {
        state.mounted = true
        const notifyAborted = () => notify()
        ordinary?.signal.addEventListener("abort", notifyAborted)
        ordinary?.connection.signal.addEventListener("abort", notifyAborted)
        return () => {
          ordinary?.signal.removeEventListener("abort", notifyAborted)
          ordinary?.connection.signal.removeEventListener("abort", notifyAborted)
          state.mounted = false
          state.images = undefined
          queueMicrotask(() => {
            if (!state.mounted) notify()
          })
        }
      },
      update(currentImages: typeof images, currentGuard?: () => boolean) {
        state.guard = currentGuard
        state.images = currentImages
        notify()
      },
    }
  }, [sessionId, ordinary])
  useLayoutEffect(() => scope?.attach(), [scope])
  useLayoutEffect(() => scope?.update(images, guard), [scope, images, guard])
  return scope?.access
}

/** 只转发打开请求；图片标签和会话归属统一由右侧 panel 管理。 */
export function ImageViewerProvider({
  children,
  onOpenImage,
  scopeId,
}: {
  children: ReactNode
  onOpenImage: (source: ImageSource, gallery?: ImageGallery, expectedPanelScopeId?: string) => void
  scopeId?: string
}) {
  const callback = useRef(onOpenImage)
  useLayoutEffect(() => {
    callback.current = onOpenImage
  }, [onOpenImage])
  const openImage = useCallback(
    (source: ImageSource, gallery?: ImageGallery) => {
      if (scopeId !== undefined) callback.current(source, gallery, scopeId)
      else if (gallery) callback.current(source, gallery)
      else callback.current(source)
    },
    [scopeId]
  )
  const value = useMemo(() => ({ openImage }), [openImage])
  return <ImageViewerContext.Provider value={value}>{children}</ImageViewerContext.Provider>
}

/** Keeps a stable opener while collecting the caller's latest data only when clicked. */
export function ImageGalleryProvider({
  children,
  getGallery,
  readOnly = false,
  access,
}: {
  children: ReactNode
  getGallery: () => ImageGallery | undefined
  readOnly?: boolean
  access?: ConversationImageScopes
}) {
  const parent = useImageViewer()
  const collector = useRef(getGallery)
  useLayoutEffect(() => {
    collector.current = getGallery
  }, [getGallery])
  const openImage = useCallback(
    (source: ImageSource, supplied?: ImageGallery) => {
      if (!parent) return
      if (imageSourceAccess(source)?.isCurrent(source) === false) return
      const galleryEligible = source.kind === "attachment" || source.kind === "generated"
      const gallery = galleryEligible ? (supplied ?? collector.current()) : undefined
      const selected = gallery?.sources.find(
        (item) => imageSourceKey(item) === imageSourceKey(source)
      )
      const opened =
        readOnly || selected?.readOnly || (galleryEligible && !selected)
          ? { ...source, readOnly: true }
          : source
      if (!gallery || !selected) {
        parent.openImage(opened)
        return
      }
      const snapshot =
        readOnly || opened.readOnly || source.draftId !== selected.draftId
          ? {
              ...gallery,
              sources: gallery.sources.map((item) =>
                item === selected ? opened : readOnly ? { ...item, readOnly: true } : item
              ),
            }
          : gallery
      parent.openImage(opened, snapshot)
    },
    [parent, readOnly]
  )
  const value = useMemo(() => (parent ? { openImage } : null), [parent, openImage])
  return (
    <ConversationImageAccessContext.Provider value={access}>
      <ImageViewerContext.Provider value={value}>{children}</ImageViewerContext.Provider>
    </ConversationImageAccessContext.Provider>
  )
}
