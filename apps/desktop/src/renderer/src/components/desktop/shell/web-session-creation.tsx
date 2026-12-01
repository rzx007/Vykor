import { useEffect, useRef, useState } from "react"
import type { OrdinarySessionCreateInput, OrdinarySessionModels } from "@rzx/client"
import { Button } from "@renderer/components/ui/button"
import { createOrdinarySession } from "@renderer/stores/desktop-session/ordinary-creation"
import type { SidebarConnection } from "@renderer/stores/desktop-session/sidebar-query"
import { ordinarySessionCreationSchema } from "@shared/business-data-schema"
import type { DesktopProject, DesktopSessionRecord } from "@shared/session-types"
import { desktopSessionRecord } from "@shared/session-view"
import { withWebRecoveryLock } from "@renderer/stores/desktop-session/web-composer-recovery"

export function WebSessionCreation({ connection, access, projects, onCreated, getNavigationRevision = () => 0 }: {
  connection: SidebarConnection
  access: Awaited<ReturnType<SidebarConnection["writeAccess"]>> & { libraryID: string }
  projects: DesktopProject[]
  getNavigationRevision?(): number
  onCreated(session: DesktopSessionRecord, navigationRevision: number): void
}): React.JSX.Element {
  const [projectId, setProjectId] = useState(projects[0]?.id ?? "")
  const [location, setLocation] = useState<OrdinarySessionCreateInput["location"]>("current")
  const [modelIndex, setModelIndex] = useState("")
  const [models, setModels] = useState<OrdinarySessionModels>()
  const [pending, setPending] = useState<OrdinarySessionCreateInput[]>([])
  const [status, setStatus] = useState("")
  const [busy, setBusy] = useState(false)
  const creating = useRef(false)
  const libraryID = access.libraryID
  const prefix = "vykor.web.creation.v1:" + encodeURIComponent(libraryID) + ":"
  const canCreate = access.operations.includes("create")
  const canRecover = access.operations.includes("create.reconcile")
  function readPending(): OrdinarySessionCreateInput[] {
    const recovered: OrdinarySessionCreateInput[] = []
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith(prefix)) continue
      const result = ordinarySessionCreationSchema.safeParse(JSON.parse(localStorage.getItem(key)!))
      if (result.success && result.data.libraryID === libraryID && key === prefix + result.data.sessionID)
        recovered.push(result.data)
    }
    return recovered
  }
  useEffect(() => {
    const refresh = () => {
      try { setPending(readPending()) }
      catch { setStatus("无法读取本机创建记录。") }
    }
    refresh()
    window.addEventListener("storage", refresh)
    return () => window.removeEventListener("storage", refresh)
  }, [libraryID, prefix])
  useEffect(() => {
    if (!canCreate || !projectId && !access.outsideProject) return
    const controller = new AbortController()
    // 切换授权项目后立即清掉旧模型选择，再读取该项目的模型。
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setModelIndex("")
    setModels(undefined)
    void connection.models({ projectId: projectId || undefined }, { signal: controller.signal }).then(result => {
      if (!controller.signal.aborted) setModels(result)
    }, error => {
      if (!controller.signal.aborted) setStatus(error instanceof Error ? error.message : String(error))
    })
    return () => controller.abort()
  }, [connection, projectId, canCreate, access.outsideProject])

  async function create(original?: OrdinarySessionCreateInput): Promise<void> {
    if (creating.current) return
    creating.current = true
    setBusy(true)
    const ownerRevision = getNavigationRevision()
    try {
      const reserved = original ? { input: original, retry: true } : await withWebRecoveryLock(prefix, () => {
        if (connection.signal.aborted) throw connection.signal.reason
        const model = modelIndex ? models?.models[Number(modelIndex)] : undefined
        const workspace = projectId ? location : "current"
        const previous = readPending().find(input => input.projectId === (projectId || undefined) &&
          input.location === workspace && input.model === model?.id && input.provider === model?.provider)
        if (previous) return { input: previous, retry: true }
        const input: OrdinarySessionCreateInput = {
          sessionID: "ordinary-" + globalThis.crypto.randomUUID(), libraryID, location: workspace,
          projectId: projectId || undefined, model: model?.id, provider: model?.provider,
        }
        try { localStorage.setItem(prefix + input.sessionID, JSON.stringify(input)) }
        catch { throw new Error("无法保存创建记录，本次未提交。") }
        return { input, retry: false }
      })
      const { input, retry } = reserved
      if (connection.signal.aborted) return
      const storageKey = prefix + input.sessionID
      setPending(readPending())
      if (retry && !canRecover) throw new Error("原创建结果待核对，当前连接没有核对权限。")
      setStatus(retry ? "正在核对…" : "正在创建…")
      const result = await createOrdinarySession(connection, input, {
        retry,
        save: () => {
          try { localStorage.setItem(storageKey, JSON.stringify(input)) } catch { return false }
          setPending(current => [...current.filter(item => item.sessionID !== input.sessionID), input])
          return true
        },
      })
      if (connection.signal.aborted) return
      localStorage.removeItem(storageKey)
      setPending(current => current.filter(item => item.sessionID !== input.sessionID))
      onCreated(desktopSessionRecord(result.session), ownerRevision)
      setStatus("")
    } catch (error) {
      if (!connection.signal.aborted) setStatus(error instanceof Error ? error.message : String(error))
    } finally {
      creating.current = false
      if (!connection.signal.aborted) setBusy(false)
    }
  }

  return <details className="mt-3">
    <summary className="cursor-pointer px-2 py-1 text-sm">新建会话</summary>
    {pending.map(input => <div key={input.sessionID} className="py-1">
      <Button type="button" size="sm" variant="outline" disabled={busy || !canRecover}
        onClick={() => void create(input)}>核对原创建请求</Button>
    </div>)}
    <form className="grid gap-2 p-2 text-sm" onSubmit={event => {
      event.preventDefault()
      if (busy || !canCreate) return
      void create()
    }}>
      <label className="grid gap-1">项目
        <select value={projectId} className="rounded border bg-background p-1" onChange={event => setProjectId(event.target.value)}>
          {access.outsideProject && <option value="">受管项目外工作区</option>}
          {projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
        </select>
      </label>
      {projectId && <label className="grid gap-1">工作位置
        <select value={location} className="rounded border bg-background p-1"
          onChange={event => setLocation(event.target.value === "worktree" ? "worktree" : "current")}>
          <option value="current">项目目录</option>
          <option value="worktree">独立 Git 工作目录</option>
        </select>
      </label>}
      <label className="grid gap-1">模型
        <select value={modelIndex} className="rounded border bg-background p-1" onChange={event => setModelIndex(event.target.value)}>
          <option value="">默认{models?.model ? ` · ${models.model}` : ""}</option>
          {models?.models.map((model, index) => <option key={index} value={index}>{model.label} · {model.provider}</option>)}
        </select>
      </label>
      <Button type="submit" size="sm" disabled={busy || !canCreate ||
        !(modelIndex || models?.model)}>创建</Button>
      {status && <p role="status">{status}</p>}
    </form>
  </details>
}
