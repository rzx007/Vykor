import type { WebContents } from "electron"
import {
  DESKTOP_EXTENSION_SCHEME,
  PLUGIN_APP_SCHEME,
  type IsolatedDocumentStore,
} from "./isolated-documents"
export function isPluginAppExternalOpenBlocked(referrer: string): boolean {
  return [PLUGIN_APP_SCHEME, DESKTOP_EXTENSION_SCHEME].some((scheme) =>
    referrer.startsWith(scheme + ":")
  )
}
export function attachPluginAppWindowPolicy(
  contents: WebContents,
  ...stores: Pick<IsolatedDocumentStore, "allowNavigation" | "pruneFrames" | "revokeOwner">[]
): () => void {
  const ownerId = contents.id
  const browserSession = contents.session
  const navigate = (
    event: Electron.Event<Electron.WebContentsWillFrameNavigateEventParams>
  ): void => {
    try {
      if (
        !stores.every((store) =>
          store.allowNavigation(
            ownerId,
            event.frame?.frameTreeNodeId ?? -1,
            event.url,
            event.isMainFrame
          )
        )
      )
        event.preventDefault()
    } catch {
      event.preventDefault()
    }
  }
  const created = (): void => {
    try {
      const ids = contents.mainFrame.framesInSubtree.map((frame) => frame.frameTreeNodeId)
      for (const store of stores) store.pruneFrames(ownerId, ids)
    } catch {
      /* A disappearing window is cleaned by the destroyed handler. */
    }
  }
  const download = (
    event: Electron.Event,
    item: Electron.DownloadItem,
    source: WebContents
  ): void => {
    if (
      source?.id === ownerId &&
      (isPluginAppExternalOpenBlocked(item.getURL()) ||
        isPluginAppExternalOpenBlocked(item.getURLChain()[0] ?? ""))
    )
      event.preventDefault()
  }
  const dispose = (): void => {
    contents.off("will-frame-navigate", navigate)
    contents.off("frame-created", created)
    browserSession.off("will-download", download)
    for (const store of stores) {
      store.revokeOwner(ownerId)
      if (contents.isDestroyed()) store.pruneFrames(ownerId, [])
    }
  }
  contents.on("will-frame-navigate", navigate)
  contents.on("frame-created", created)
  browserSession.on("will-download", download)
  contents.once("destroyed", dispose)
  return dispose
}
