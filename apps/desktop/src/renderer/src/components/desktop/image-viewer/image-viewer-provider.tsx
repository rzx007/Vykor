/* eslint-disable react-refresh/only-export-components */
import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useId,
  type ReactNode,
} from "react"
import {
  imageSourceAccess,
  imageSourceKey,
  makeGeneratedImageSource,
  type ConversationImageAccess,
  type ImageGallery,
  type ImageSource,
} from "./image-source"
import { useDesktopSessionStore } from "@renderer/stores/desktop-session"
import { isSupersededModelPart } from "@rzx/client"
import type { DesktopDaemonStatus, DesktopSessionPart } from "@shared/session-types"

type ImageViewerContextValue = { openImage: (source: ImageSource, gallery?: ImageGallery) => void }
const ImageViewerContext = createContext<ImageViewerContextValue | null>(null)
export const useImageViewer = () => useContext(ImageViewerContext)
const ConversationImageAccessContext = createContext<ConversationImageAccess | undefined>(undefined)
export const useConversationImageAccess = () => useContext(ConversationImageAccessContext)

function daemonImageScope(daemon: DesktopDaemonStatus): string | undefined {
  return daemon.phase === "ready" ? JSON.stringify([daemon.url, daemon.updatedAt]) : undefined
}

export function useConversationImageScope(
  sessionId: string | undefined,
  parts: readonly DesktopSessionPart[],
  guard?: () => boolean
): ConversationImageAccess | undefined {
  const id = useId()
  const connection = useDesktopSessionStore((state) => daemonImageScope(state.daemonStatus))
  const rootId = useDesktopSessionStore((state) => state.activeSessionId)
  const scope = useMemo(() => {
    if (!sessionId) return undefined
    const listeners = new Set<() => void>()
    const state = {
      mounted: false,
      revoked: false,
      generated: new Map<string, DesktopSessionPart>(),
      attachments: new Set<string>(),
      guard: undefined as (() => boolean) | undefined,
    }
    const notify = () => {
      for (const listener of listeners) listener()
    }
    const access: ConversationImageAccess = {
      id: JSON.stringify([id, sessionId, rootId, connection]),
      sessionId,
      isCurrent: (source) => {
        if (!state.mounted || state.revoked || state.guard?.() === false) return false
        const current = useDesktopSessionStore.getState()
        if (
          !connection ||
          current.activeSessionId !== rootId ||
          daemonImageScope(current.daemonStatus) !== connection
        )
          return false
        if (source.kind === "attachment") {
          return source.sessionId === sessionId && state.attachments.has(source.assetId)
        }
        if (source.kind !== "generated" || source.sessionId !== sessionId) return false
        const part = state.generated.get(source.partId)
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
        const unsubscribe = useDesktopSessionStore.subscribe(notify)
        const stopWatchingOwner = window.desktop?.sessions?.onImageAccessRevoked?.((revokedId) => {
          if (revokedId !== sessionId) return
          state.revoked = true
          notify()
        })
        return () => {
          unsubscribe()
          stopWatchingOwner?.()
          state.mounted = false
          queueMicrotask(() => {
            if (!state.mounted) notify()
          })
        }
      },
      update(currentParts: readonly DesktopSessionPart[], currentGuard?: () => boolean) {
        state.guard = currentGuard
        state.generated.clear()
        state.attachments.clear()
        for (const part of currentParts) {
          if (part.sessionId !== sessionId || part.status !== "completed") continue
          if (part.type === "attachment" && !isSupersededModelPart(part)) {
            state.attachments.add(part.assetId)
          } else if (part.metadata.generatedImage === true) {
            state.generated.set(part.id, part)
          }
        }
        notify()
      },
    }
  }, [id, sessionId, rootId, connection])
  useLayoutEffect(() => scope?.attach(), [scope])
  useLayoutEffect(() => scope?.update(parts, guard), [scope, parts, guard])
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
  access?: ConversationImageAccess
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
