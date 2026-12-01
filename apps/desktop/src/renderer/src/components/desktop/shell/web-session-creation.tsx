import { useEffect, useState } from "react"
import type { OrdinarySessionCreateInput, OrdinarySessionModels } from "@rzx/client"
import { Button } from "@renderer/components/ui/button"
import { createOrdinarySession } from "@renderer/stores/desktop-session/ordinary-creation"
import type { SidebarConnection } from "@renderer/stores/desktop-session/sidebar-query"
import { ordinarySessionCreationSchema } from "@shared/business-data-schema"
import type { DesktopProject, DesktopSessionRecord } from "@shared/session-types"
import { desktopSessionRecord } from "@shared/session-view"

export function WebSessionCreation({ connection, access, projects, onCreated }: {
  connection: SidebarConnection
  access: Awaited<ReturnType<SidebarConnection["writeAccess"]>> & { libraryID: string }
  projects: DesktopProject[]
  onCreated(session: DesktopSessionRecord): void
}): React.JSX.Element {
  const [projectId, setProjectId] = useState(projects[0]?.id ?? "")
  const [location, setLocation] = useState<OrdinarySessionCreateInput["location"]>("current")
  const [modelIndex, setModelIndex] = useState("")
  const [models, setModels] = useState<OrdinarySessionModels>()
  const [pending, setPending] = useState<OrdinarySessionCreateInput[]>([])
  const [status, setStatus] = useState("")
  const [busy, setBusy] = useState(false)
  const libraryID = access.libraryID
  const prefix = "vykor.web.creation.v1:" + encodeURIComponent(libraryID) + ":"
  const canCreate = access.operations.includes("create")
  const canRecover = access.operations.includes("create.reconcile")
  useEffect(() => {
    try {
      const recovered: OrdinarySessionCreateInput[] = []
      for (let index = 0; index < localStorage.length; index++) {
        const key = localStorage.key(index)
        if (!key?.startsWith(prefix)) continue
        const result = ordinarySessionCreationSchema.safeParse(JSON.parse(localStorage.getItem(key)!))
        if (result.success && result.data.libraryID === libraryID && key === prefix + result.data.sessionID)
          recovered.push(result.data)
      }
      setPending(recovered)
    } catch {
      setStatus("无法读取本机创建记录。")
    }
  }, [libraryID, prefix])
  useEffect(() => {
    if (!canCreate || !projectId && !access.outsideProject) return
    const controller = new AbortController()
    setModelIndex("")
    setModels(undefined)
    void connection.models({ projectId: projectId || undefined }, { signal: controller.signal }).then(setModels, error => {
      if (!controller.signal.aborted) setStatus(error instanceof Error ? error.message : String(error))
    })
    return () => controller.abort()
  }, [connection, projectId, canCreate, access.outsideProject])

  async function create(input: OrdinarySessionCreateInput, retry: boolean): Promise<void> {
    setBusy(true)
    setStatus(retry ? "正在核对…" : "正在创建…")
    const storageKey = prefix + input.sessionID
    try {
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
      onCreated(desktopSessionRecord(result.session))
      setStatus("")
    } catch (error) {
      if (!connection.signal.aborted) setStatus(error instanceof Error ? error.message : String(error))
    } finally {
      if (!connection.signal.aborted) setBusy(false)
    }
  }

  return <details className="mt-3">
    <summary className="cursor-pointer px-2 py-1 text-sm">新建会话</summary>
    {pending.map(input => <div key={input.sessionID} className="py-1">
      <Button type="button" size="sm" variant="outline" disabled={busy || !canRecover}
        onClick={() => void create(input, true)}>核对原创建请求</Button>
    </div>)}
    <form className="grid gap-2 p-2 text-sm" onSubmit={event => {
      event.preventDefault()
      if (busy || !canCreate) return
      const model = modelIndex ? models?.models[Number(modelIndex)] : undefined
      const workspace = projectId ? location : "current"
      const original = pending.find(input => input.projectId === (projectId || undefined) &&
        input.location === workspace && input.model === model?.id && input.provider === model?.provider)
      void create(original ?? {
        sessionID: "ordinary-" + globalThis.crypto.randomUUID(), libraryID, location: workspace,
        projectId: projectId || undefined, model: model?.id, provider: model?.provider,
      }, !!original)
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
