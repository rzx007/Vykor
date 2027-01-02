import { EventEmitter } from "node:events"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { createDownloadCenter } from "../download-center"
import { registerBrowserDownloads } from "../browser-downloads"

const native = vi.hoisted(() => ({ open: vi.fn(), reveal: vi.fn(), confirm: vi.fn() }))
vi.mock("electron", () => ({
  shell: { openPath: native.open, showItemInFolder: native.reveal },
  dialog: { showMessageBox: native.confirm },
}))

let root: string, file: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "download-center-"))
  file = join(root, "history.json")
  vi.resetAllMocks()
})
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

function transfer(name = "mail.txt") {
  return Object.assign(new EventEmitter(), {
    getFilename: () => name, getSavePath: vi.fn(() => ""), getReceivedBytes: vi.fn(() => 4),
    getTotalBytes: () => 20, getURL: () => "https://example.test/path?token=secret",
    getURLChain: () => ["https://cdn.test/login"], cancel: vi.fn(), setSaveDialogOptions: vi.fn(),
  })
}
const plugin = { kind: "plugin", name: "收件箱" } as const
const browser = { kind: "browser" } as const

it("shares one list across isolated guests and removes browser, frame and transfer listeners on abort", async () => {
  const center = createDownloadCenter(file)
  const session = new EventEmitter()
  const owner = new EventEmitter()
  const stop = registerBrowserDownloads(session as never, () => owner as never, center)
  const guest = Object.assign(new EventEmitter(), { hostWebContents: owner, session, isDestroyed: () => false, getType: () => "webview" })
  function attempt(source: object, item = transfer("browser.txt")) {
    const event = { preventDefault: vi.fn() }
    session.emit("will-download", event, item, source)
    return event.preventDefault
  }
  expect(attempt({ ...guest, hostWebContents: {} })).toHaveBeenCalledOnce()
  expect(attempt({ ...guest, session: {} })).toHaveBeenCalledOnce()
  expect(attempt({ ...guest, getType: () => "window" })).toHaveBeenCalledOnce()
  const first = transfer()
  const page = new AbortController()
  expect(center.start(first as never, plugin, page.signal)).toBe(true)
  const other = transfer()
  expect(center.start(other as never, plugin, page.signal)).toBe(false)
  const tab = transfer("browser.txt")
  expect(attempt(guest, tab)).not.toHaveBeenCalled()
  expect(attempt(guest)).not.toHaveBeenCalled()
  for (const item of [tab, first]) expect(item.setSaveDialogOptions).toHaveBeenCalledOnce()
  const records = center.list()
  expect(records).toHaveLength(3)
  expect(records.map(row => row.source)).toEqual([browser, browser, plugin])
  await expect(center.request({ action: "open", id: records[0]!.id, path: file }, {} as never, () => {})).rejects.toThrow()
  expect(native.open).not.toHaveBeenCalled()
  page.abort()
  expect(first.cancel).toHaveBeenCalledOnce()
  expect(tab.cancel).not.toHaveBeenCalled()
  await center.request({ action: "cancel", id: records[1]!.id }, {} as never, () => {})
  expect(tab.cancel).toHaveBeenCalledOnce()
  expect(center.list().filter(x => x.state === "progressing")).toHaveLength(1)
  guest.emit("destroyed")
  stop()
  expect(tab.listenerCount("updated")).toBe(0)
  expect(session.listenerCount("will-download")).toBe(0)
  expect(guest.listenerCount("destroyed")).toBe(0)
  await center.close()
  expect(center.list().every(x => x.state === "cancelled")).toBe(true)
})

it("persists only terminal metadata and local receipts, reopens by id, clears history without deleting files", async () => {
  const center = createDownloadCenter(file)
  const target = join(root, "renamed.txt")
  await writeFile(target, "data")
  const item = transfer()
  const signal = new AbortController().signal
  center.start(item as never, browser, signal)
  const id = center.list()[0]!.id
  item.getSavePath.mockReturnValue(target)
  item.emit("done", {}, "completed")
  const cancelled = transfer()
  center.start(cancelled as never, plugin, signal)
  cancelled.getSavePath.mockReturnValue(join(root, "forgotten.txt"))
  cancelled.emit("done", {}, "cancelled")
  await center.close()
  const stored = await readFile(file, "utf8")
  expect(stored).not.toMatch(/secret|https:|forgotten/)
  const restored = createDownloadCenter(file)
  const records = restored.list()
  expect(records).toHaveLength(2)
  expect(records[1]).toMatchObject({ id, filename: "renamed.txt", state: "completed" })
  expect(JSON.stringify(records)).not.toContain("path")
  const act = (action: string) => restored.request({ action, id }, {} as never, () => {})
  await act("reveal")
  expect(native.reveal).toHaveBeenCalledWith(target)
  native.confirm.mockResolvedValueOnce({ response: 0 })
  await act("open")
  expect(native.open).not.toHaveBeenCalled()
  native.confirm.mockResolvedValueOnce({ response: 1 })
  native.open.mockResolvedValueOnce("")
  await act("open")
  expect(native.open).toHaveBeenCalledWith(target)
  const inFlight = transfer()
  restored.start(inFlight as never, browser, signal)
  await restored.request({ action: "clear" }, {} as never, () => {})
  expect(restored.list()).toHaveLength(1)
  expect(inFlight.cancel).not.toHaveBeenCalled()
  expect(await readFile(target, "utf8")).toBe("data")
  expect(await act("reveal")).toBe(false)
  await restored.close()
  expect(createDownloadCenter(file).list().map(x => x.state)).toEqual(["cancelled"])
})

it("drops malformed history and rejects moved files, stale callers and stale completion events", async () => {
  await writeFile(file, "[broken")
  const center = createDownloadCenter(file)
  expect(center.list()).toEqual([])
  const item = transfer()
  center.start(item as never, browser, new AbortController().signal)
  const id = center.list()[0]!.id
  const target = join(root, "old.txt")
  item.getSavePath.mockReturnValue(target)
  item.emit("done", {}, "completed")
  item.emit("done", {}, "cancelled")
  expect(await center.request({ action: "reveal", id }, {} as never, () => {})).toBe(false)
  await writeFile(target, "test")
  await expect(center.request({ action: "reveal", id }, {} as never, () => { throw Error("expired") })).rejects.toThrow()
  expect(native.reveal).not.toHaveBeenCalled()
  await center.close()
})

it("keeps chosen downloads after page and browser teardown, discards unconfirmed prompts, scopes revoked grants", async () => {
  const center = createDownloadCenter(file)
  const owner = new AbortController()
  const pending = transfer("pending")
  const chosen = [transfer("inbox"), transfer("other page"), transfer("other plugin"), transfer("tab")]
  const keys = Array.from({ length: 3 }, () => new AbortController())
  const pages = keys.map(() => new AbortController())
  center.start(pending as never, browser, owner.signal)
  chosen.forEach((item, index) => {
    if (index < keys.length) center.start(item as never, plugin, pages[index]!.signal, { signal: keys[index]!.signal })
    else center.start(item as never, browser, owner.signal)
    item.getSavePath.mockReturnValue(join(root, item.getFilename()))
  })
  owner.abort()
  pages.forEach(page => page.abort())
  expect(pending.cancel).toHaveBeenCalledOnce()
  expect(chosen.every(item => !item.cancel.mock.calls.length)).toBe(true)
  keys[0]!.abort()
  expect(chosen.map(item => item.cancel.mock.calls.length)).toEqual([1, 0, 0, 0])
  keys[1]!.abort()
  expect(chosen.map(item => item.cancel.mock.calls.length)).toEqual([1, 1, 0, 0])
  chosen[2]!.emit("done", {}, "completed")
  chosen[3]!.emit("done", {}, "completed")
  keys[2]!.abort()
  expect(chosen[2]!.cancel).not.toHaveBeenCalled()
  await center.close()
  expect(createDownloadCenter(file).list().filter(row => row.state === "completed")).toHaveLength(2)
})

it("releases interrupted transfers even if Chromium never sends done, so the same page can retry", async () => {
  const center = createDownloadCenter(file)
  const page = new AbortController()
  const item = transfer()
  const finished = vi.fn()
  center.start(item as never, plugin, page.signal, { filename: "../report.csv", onFinish: finished })
  expect(item.setSaveDialogOptions).toHaveBeenCalledWith(expect.objectContaining({ defaultPath: "_report.csv" }))
  item.emit("updated", {}, "interrupted")
  expect(item.cancel).not.toHaveBeenCalled()
  await new Promise<void>(resolve => setImmediate(resolve))
  expect(finished).toHaveBeenCalledOnce()
  expect(item.cancel).toHaveBeenCalledOnce()
  item.emit("done", {}, "completed")
  expect(center.list()).toMatchObject([{ state: "interrupted" }])
  expect(center.start(transfer() as never, plugin, page.signal)).toBe(true)
  await center.close()
})

it("only prompts for live downloads and records cancellation when the confirmed exit commits", async () => {
  const center = createDownloadCenter(file)
  expect(await center.confirmExit()).toBe(true)
  expect(native.confirm).not.toHaveBeenCalled()
  const item = transfer()
  center.start(item as never, browser, new AbortController().signal)
  native.confirm.mockResolvedValueOnce({ response: 0 })
  expect(await center.confirmExit()).toBe(false)
  item.getReceivedBytes.mockReturnValue(13)
  item.emit("updated", {}, "progressing")
  expect(center.list()[0]).toMatchObject({ state: "progressing", received: 13 })
  native.confirm.mockResolvedValueOnce({ response: 1 })
  expect(await center.confirmExit()).toBe(true)
  expect(item.cancel).not.toHaveBeenCalled()
  await center.close()
  expect(item.cancel).toHaveBeenCalledOnce()
  expect(createDownloadCenter(file).list()[0]).toMatchObject({ state: "cancelled", received: 13 })
})
