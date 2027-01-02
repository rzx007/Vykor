import type { DownloadItem, Session, WebContents } from "electron"
import type { DownloadCenter } from "./download-center"

// One listener for the persistent browser partition, even when tabs are replaced.
export function registerBrowserDownloads(
  browser: Session,
  main: () => WebContents | undefined,
  center: DownloadCenter
) {
  function download(event: Electron.Event, item: DownloadItem, guest: WebContents) {
    const owner = main()
    if (event.defaultPrevented || !owner || !guest || guest.isDestroyed() ||
      guest.session !== browser || guest.getType() !== "webview" || guest.hostWebContents !== owner) {
      event.preventDefault()
      return
    }
    const page = new AbortController()
    const closed = () => page.abort()
    if (!center.start(item, { kind: "browser" }, page.signal, {
      onFinish: () => { guest.off("destroyed", closed) },
    })) return event.preventDefault()
    guest.once("destroyed", closed)
  }
  browser.on("will-download", download)
  return () => { browser.off("will-download", download) }
}
