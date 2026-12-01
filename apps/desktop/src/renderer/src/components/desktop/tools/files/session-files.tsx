import { useEffect, useState } from "react"
import type { SessionDirectoryResult, SessionTextFileResult } from "@rzx/client"
import { Button } from "@renderer/components/ui/button"
import { sidebarQuery, useSidebarConnection, type SidebarConnection } from "@renderer/stores/desktop-session/sidebar-query"
import { TreeFileIcon } from "./tree-file-icon"

type Reading<T> = { result?: T; error?: string }

function useFileRead<T>(read: (signal: AbortSignal) => Promise<T>, identity: string): Reading<T> {
  const [reading, setReading] = useState<Reading<T>>({})
  useEffect(() => {
    const controller = new AbortController()
    void read(controller.signal).then(result => {
      if (!controller.signal.aborted) setReading({ result })
    }, error => {
      if (!controller.signal.aborted) setReading({ error: error instanceof Error ? error.message : String(error) })
    })
    return () => controller.abort()
    // Each reader is mounted for a single connection, session and path.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [identity])
  return reading
}

export function SessionFiles({ sessionID, requestedPath }: { sessionID: string; requestedPath?: string }): React.JSX.Element {
  const connection = useSidebarConnection()
  return connection
    ? <SessionFileBrowser key={JSON.stringify([sidebarQuery.revision(), sessionID])}
        connection={connection} sessionID={sessionID} requestedPath={requestedPath} />
    : <p role="status" className="p-3">会话文件暂不可用。{sidebarQuery.reason}</p>
}

function SessionFileBrowser({ connection, sessionID, requestedPath }: {
  connection: SidebarConnection; sessionID: string; requestedPath?: string
}): React.JSX.Element {
  const [tabs, setTabs] = useState<string[]>(() => requestedPath ? [requestedPath] : [])
  const [active, setActive] = useState(requestedPath)
  function open(path: string): void {
    setTabs(previous => previous.includes(path) ? previous : [...previous, path])
    setActive(path)
  }
  useEffect(() => { if (requestedPath) open(requestedPath) }, [requestedPath])
  return <div className="flex h-full min-h-0 min-w-0 flex-col">
    <h3 className="border-b px-3 py-2 text-sm font-medium">会话工作区文件</h3>
    <div className="grid min-h-0 flex-1 grid-cols-[minmax(7rem,1fr)_minmax(0,2fr)]">
      <div aria-label="会话文件树" className="overflow-auto border-r p-2 text-sm">
        <SessionDirectory path="." connection={connection} sessionID={sessionID} onOpen={open} />
      </div>
      <div className="flex min-w-0 flex-col overflow-hidden">
        {tabs.length ? <div aria-label="已打开的会话文件" className="flex shrink-0 overflow-auto border-b">
          {tabs.map(path => <Button key={path} title={path} aria-pressed={path === active}
            variant={path === active ? "secondary" : "ghost"} size="sm" onClick={() => setActive(path)}>
            {path.split("/").at(-1)}
          </Button>)}
        </div> : null}
        {active ? <SessionText key={active} path={active} connection={connection} sessionID={sessionID} />
          : <p className="p-3 text-sm text-muted-foreground">选择文件以预览</p>}
      </div>
    </div>
  </div>
}

function SessionDirectory({ path, connection, sessionID, onOpen }: {
  path: string; connection: SidebarConnection; sessionID: string; onOpen: (path: string) => void
}): React.JSX.Element {
  const { result, error } = useFileRead<SessionDirectoryResult>(signal => connection.listFiles(sessionID, path, signal), path)
  if (!result) return <p role="status" className="p-1">{error ?? "正在读取目录…"}</p>
  return <>
    {result.entries.map(entry => entry.kind === "directory"
      ? <DirectoryEntry key={entry.path} path={entry.path} name={entry.name}
          connection={connection} sessionID={sessionID} onOpen={onOpen} />
      : <Button key={entry.path} className="flex h-auto w-full justify-start px-1 py-1" title={entry.path}
          variant="ghost" size="sm" onClick={() => onOpen(entry.path)}>
          <TreeFileIcon path={entry.path} className="size-4 shrink-0" /><span className="truncate">{entry.name}</span>
        </Button>)}
    {result.truncated && <p className="p-1 text-muted-foreground">目录结果已截断</p>}
    {!result.entries.length && <p className="p-1 text-muted-foreground">没有可读取的文件</p>}
  </>
}

function DirectoryEntry({ name, ...props }: Parameters<typeof SessionDirectory>[0] & { name: string }): React.JSX.Element {
  const [expanded, setExpanded] = useState(false)
  const [opened, setOpened] = useState(false)
  return <details onToggle={event => {
    setExpanded(event.currentTarget.open)
    if (event.currentTarget.open) setOpened(true)
  }}>
    <summary className="cursor-pointer truncate px-1 py-1" title={props.path}>{name}</summary>
    {opened && <div className="pl-3" hidden={!expanded}><SessionDirectory {...props} /></div>}
  </details>
}

function SessionText({ path, connection, sessionID }: {
  path: string; connection: SidebarConnection; sessionID: string
}): React.JSX.Element {
  const { result, error } = useFileRead<SessionTextFileResult>(signal => connection.readFile(sessionID, path, signal), path)
  if (!result) return <p role="status" className="p-3 text-sm">{error ?? "正在读取文件…"}</p>
  return <div className="min-h-0 flex-1 overflow-auto p-3">
    <p className="mb-2 break-all text-xs text-muted-foreground">{result.path}</p>
    {result.truncated && <p role="status" className="mb-2 text-sm">文件较大，预览已截断。</p>}
    <pre className="whitespace-pre-wrap break-words text-sm">{result.content}</pre>
  </div>
}
