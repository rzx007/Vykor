import { Download, FolderOpen, ExternalLink, X } from "lucide-react"
import { useEffect, useState } from "react"
import { Button } from "@renderer/components/ui/button"
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@renderer/components/ui/popover"
import { toast } from "@renderer/lib/toast"

import type { DownloadRecord, DownloadAction } from "@shared/downloads"

const labels = { completed: "下载完成", cancelled: "已取消", interrupted: "下载中断，请重新下载" }

export function DownloadCenter({ open, setOpen }: { open: boolean; setOpen(value: boolean): void }) {
  const api = window.desktop?.downloads
  const [items, setItems] = useState<DownloadRecord[] | null>([])
  useEffect(() => {
    if (!api) return
    let revision = 0
    const load = async () => {
      const current = ++revision
      const rows = await api.list().catch(() => null)
      if (current === revision) setItems(rows)
    }
    const unsubscribe = api.onChanged(load)
    void load()
    return () => {
      revision++
      unsubscribe()
    }
  }, [api])
  if (!api) return null
  const active = items?.filter(item => item.state === "progressing").length ?? 0
  if (!active && !open) return null
  async function run(request: DownloadAction) {
    try {
      if (await api!.action(request)) return
      toast.error("下载记录已失效，或文件已移动或删除。")
    } catch { toast.error("下载操作未完成，请重试。") }
  }
  return <Popover open={open} onOpenChange={setOpen}>
    <PopoverTrigger render={<Button size="icon" variant="ghost" aria-label="下载中心" title="下载中心" className="relative size-7" />}>
      <Download aria-hidden />
      {active > 0 && <span className="absolute -right-1 -top-0.5 rounded-full bg-primary px-1 text-[10px] text-primary-foreground">{active}</span>}
    </PopoverTrigger>
    <PopoverContent align="end" sideOffset={8}
      className="titlebar-no-drag w-96 max-w-[calc(100vw-1rem)] gap-1 p-2 motion-reduce:animate-none">
      <div className="flex items-center justify-between gap-2 pl-2">
        <PopoverTitle>下载中心</PopoverTitle>
        <Button variant="ghost" size="sm" aria-label="清除下载记录" title="清除记录，保留本地文件"
          disabled={!items || items.length === active} onClick={() => void run({ action: "clear" })}>清除记录</Button>
      </div>
      {items?.length ? <ul className="max-h-[min(60vh,28rem)] divide-y overflow-y-auto">
        {items.map(({ id, source, time, filename, received, total, state }) => {
          const percent = total > 0 ? Math.min(100, Math.floor(100 * received / total)) : undefined
          return <li key={id} className="flex items-center gap-1 px-2 py-2.5 text-sm">
            <div className="min-w-0 flex-1">
              <bdi className="block truncate" title={filename}>{filename}</bdi>
              <p className="truncate text-xs text-muted-foreground">
                {source.kind === "browser" ? "内置浏览器" : "插件 · " + source.name} · {new Date(time).toLocaleString()}
              </p>
              {state === "progressing" ? <div className="flex items-center gap-2 text-xs">
                <progress aria-label={"下载进度 " + filename} className="h-1.5 min-w-0 flex-1" max={100} value={percent} />
                {percent === undefined ? "下载中" : percent + "%"}
              </div> : <span className="text-xs text-muted-foreground">{labels[state]}</span>}
            </div>
            {state === "progressing" && <Button size="icon" variant="ghost" aria-label={"取消下载 " + filename}
              title="取消下载" onClick={() => void run({ action: "cancel", id })}><X /></Button>}
            {state === "completed" && <>
              <Button size="icon" variant="ghost" aria-label={"打开文件 " + filename} title="打开文件"
                onClick={() => void run({ action: "open", id })}><ExternalLink /></Button>
              <Button size="icon" variant="ghost" aria-label={"打开所在文件夹 " + filename} title="打开所在文件夹"
                onClick={() => void run({ action: "reveal", id })}><FolderOpen /></Button>
            </>}
          </li>
        })}
      </ul> : <p role="status" className="px-2 py-4 text-sm text-muted-foreground">{items ? "暂无下载记录" : "暂时无法读取下载记录"}</p>}
    </PopoverContent>
  </Popover>
}
