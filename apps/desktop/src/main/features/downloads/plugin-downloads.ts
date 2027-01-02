import type { DownloadItem, WebContents } from "electron"
import type { DownloadCenter } from "./download-center"

export interface PluginDownload {
  url: string
  filename: string
  name: string
  page: AbortSignal
  signal: AbortSignal
  finished(): void
}

// Only a Blob created by the trusted top document can enter the native download queue.
// The trusted renderer keeps the object URL alive until Chromium has acquired it.
export function startPluginDownload(
  center: DownloadCenter,
  owner: WebContents,
  origin: string,
  input: PluginDownload
): Promise<boolean> {
  const { url, signal, page } = input
  const prefix = "blob:" + origin + "/"
  const current = () => !signal.aborted && !page.aborted && !owner.isDestroyed() && owner.isFocused()
  if (!current() || !url.startsWith(prefix) ||
      !/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(url.slice(prefix.length))) {
    return Promise.resolve(false)
  }
  const session = owner.session
  return new Promise(resolve => {
    const timer = setTimeout(() => settle(false), 10_000)
    function settle(accepted: boolean) {
      clearTimeout(timer)
      session.off("will-download", receive)
      resolve(accepted)
    }
    function receive(event: Electron.Event, item: DownloadItem, source: WebContents) {
      if (item.getURL() !== url) return
      const accepted = !event.defaultPrevented && source === owner && current() &&
        item.getURLChain().every(hop => hop === url) &&
        center.start(item, { kind: "plugin", name: input.name }, page, {
          signal, filename: input.filename, onFinish: input.finished,
        })
      if (!accepted) event.preventDefault()
      settle(accepted)
    }
    session.on("will-download", receive)
    try { owner.downloadURL(url) }
    catch { settle(false) }
  })
}
