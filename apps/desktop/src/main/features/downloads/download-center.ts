import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { stat, rename, writeFile, rm } from "node:fs/promises"
import { basename, isAbsolute } from "node:path"
import { dialog, shell, type BrowserWindow, type DownloadItem } from "electron"
import { z } from "zod"
import type { DownloadRecord } from "../../../shared/downloads"

function downloadFilename(name: string) {
  let filename = name.replace(/[\\/:<>"|?*\p{Cc}]/gu, "_").replace(/^[. ]+|[. ]+$/g, "")
  if (!filename || /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(filename)) filename = "_" + filename
  return filename
}

async function writeJsonAtomic(file: string, rows: Receipt[]) {
  const temporary = file + "." + randomUUID() + ".tmp"
  try {
    await writeFile(temporary, JSON.stringify(rows), { mode: 0o600 })
    await rename(temporary, file)
  } finally {
    await rm(temporary, { force: true })
  }
}

const limit = 100
const sourceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("browser") }),
  z.object({ kind: z.literal("plugin"), name: z.string() }),
])
const receiptSchema = z.object({
  id: z.string().uuid(), source: sourceSchema, time: z.number(), filename: z.string(),
  received: z.number(), total: z.number(), state: z.enum(["completed", "cancelled", "interrupted"]),
  path: z.string().refine(isAbsolute).optional(),
})
const requestSchema = z.union([
  z.object({ action: z.literal("clear") }).strict(),
  z.object({ action: z.enum(["cancel", "reveal", "open"]), id: z.string().uuid() }).strict(),
])
type Receipt = z.infer<typeof receiptSchema>
type Transfer = Omit<Receipt, "path" | "state"> & { state: "progressing" }
type Source = Receipt["source"]
type Options = { signal?: AbortSignal; filename?: string; onFinish?(): void }
type Active = { row: Transfer; signal: AbortSignal; cancel(): void }

function load(file?: string): Receipt[] {
  if (!file) return []
  try {
    return receiptSchema.array().max(limit).parse(JSON.parse(readFileSync(file, "utf8")))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn("[downloads] Cannot read download history")
    return []
  }
}

export type DownloadCenter = ReturnType<typeof createDownloadCenter>

// The profile owns the history. Only the native DownloadItem and the private receipt know the path.
export function createDownloadCenter(file?: string) {
  const active = new Map<string, Active>()
  const history = load(file)
  const listeners = new Set<() => void>()
  let pending = Promise.resolve(true)
  const cleanups = new Set<() => void>()
  let closed = false

  function changed() {
    for (const listener of listeners) listener()
  }
  function save() {
    if (file) {
      const snapshot = history.slice()
      pending = pending.then(() => writeJsonAtomic(file, snapshot)).then(() => true, () => {
        console.warn("[downloads] Cannot save download history")
        return false
      })
    }
    changed()
    return pending
  }
  function list(): DownloadRecord[] {
    return [
      ...Array.from(active.values(), entry => ({ ...entry.row })).reverse(),
      ...history.map(({ id, time, source, filename, state, received, total }) => ({
        id, time, source, filename, state, received, total,
      })),
    ]
  }
  function start(item: DownloadItem, source: Source, signal: AbortSignal, options: Options = {}) {
    if (closed || options.signal?.aborted || signal.aborted || item.getSavePath()) return false
    // A plugin page may request one chooser/transfer at a time, even after an asynchronous fetch.
    if (source.kind === "plugin" && [...active.values()].some(entry => entry.signal === signal)) return false
    const filename = downloadFilename(options.filename ?? item.getFilename())
    item.setSaveDialogOptions({
      title: "保存下载文件",
      ...(options.filename && { defaultPath: filename }),
      properties: ["createDirectory", "showOverwriteConfirmation"],
    })
    const id = randomUUID()
    const bytes = () => ({ received: item.getReceivedBytes(), total: item.getTotalBytes() })
    const row: Transfer = {
      id, time: Date.now(), source, filename, state: "progressing", ...bytes(),
    }
    function ownerClosed() {
      // Only a transfer for which the user has chosen a destination can outlive the guest.
      if (!item.getSavePath()) return cancel()
    }
    function finish(state: Receipt["state"]) {
      if (!active.delete(id)) return
      item.off("updated", update)
      item.off("done", done)
      signal.removeEventListener("abort", ownerClosed)
      options.signal?.removeEventListener("abort", cancel)
      options.onFinish?.()
      const path = state === "completed" ? item.getSavePath() : ""
      history.unshift({ ...row, ...bytes(), state, ...(isAbsolute(path) && { path, filename: basename(path) }) })
      history.length = Math.min(history.length, limit)
      void save()
    }
    function cancel() {
      if (!active.has(id)) return
      finish("cancelled")
      item.cancel()
    }
    function update(_event: Electron.Event, state: "progressing" | "interrupted") {
      if (state === "progressing") {
        Object.assign(row, bytes())
        changed()
        return
      }
      // Resumable interruptions need not emit "done". Avoid re-entering Chromium inside "updated".
      setImmediate(() => {
        if (!active.has(id)) return
        finish("interrupted")
        item.cancel()
      })
    }
    function done(_event: Electron.Event, state: Receipt["state"]) { finish(state) }
    active.set(id, { row, signal, cancel })
    options.signal?.addEventListener("abort", cancel, { once: true })
    signal.addEventListener("abort", ownerClosed, { once: true })
    item.on("updated", update)
    item.once("done", done)
    changed()
    return true
  }

  async function request(input: unknown, window: BrowserWindow, current: () => void) {
    const action = requestSchema.parse(input)
    if (action.action === "clear") {
      history.length = 0
      return save()
    }
    if (action.action === "cancel") {
      const transfer = active.get(action.id)
      transfer?.cancel()
      return !!transfer
    }
    const receipt = history.find(row => row.id === action.id)
    if (receipt?.state !== "completed" || !receipt.path) return false
    const path = receipt.path
    if (!(await stat(path).catch(() => undefined))?.isFile()) return false
    current()
    if (!history.includes(receipt)) return false
    if (action.action === "reveal") {
      shell.showItemInFolder(path)
      return true
    }
    const { response } = await dialog.showMessageBox(window, {
      type: "question", message: "打开下载的文件？", detail: path + "\n请确认文件来源可信。",
      buttons: ["取消", "打开"], defaultId: 0, cancelId: 0,
    })
    if (response !== 1) return true
    current()
    return history.includes(receipt) && !(await shell.openPath(path))
  }

  function cancelAll() {
    for (const transfer of active.values()) transfer.cancel()
  }

  return {
    list, start, request, cancelAll,
    async confirmExit() {
      if (!active.size) return true
      const { response } = await dialog.showMessageBox({
        type: "question", message: "仍有 " + active.size + " 个下载任务，确定退出吗？",
        detail: "退出会取消未完成的下载。", buttons: ["继续下载", "取消下载并退出"], defaultId: 0, cancelId: 0,
      })
      return response === 1
    },
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    onClose(cleanup: () => void) { cleanups.add(cleanup) },
    async close() {
      closed = true
      for (const cleanup of cleanups) cleanup()
      cleanups.clear()
      listeners.clear()
      cancelAll()
      await pending
    },
  }
}
