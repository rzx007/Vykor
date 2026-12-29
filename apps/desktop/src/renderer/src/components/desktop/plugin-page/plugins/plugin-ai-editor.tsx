import { useEffect, useMemo, useRef, useState } from "react"
import { Button } from "@renderer/components/ui/button"
import { Checkbox } from "@renderer/components/ui/checkbox"
import { Input } from "@renderer/components/ui/input"
import { toast } from "@renderer/lib/toast"
import type { PluginAIEditor, PluginAISettings } from "@vykor/protocol"
import type { DesktopPluginInfo } from "@shared/plugin-types"

type LoadState = { kind: "loading" } | { kind: "unsupported" } | { kind: "error"; message: string } |
  { kind: "ready"; editor: PluginAIEditor }

export function supportsPluginAIManagement(plugin: DesktopPluginInfo): boolean {
  return plugin.scope === "user" && plugin.installation === "installed" &&
    plugin.permissions.requested.some(permission => permission === "ai:model" || permission === "ai:model?" ||
      permission === "ai:assistant" || permission === "ai:assistant?")
}

export function PluginAIEditorPanel({ pluginId, pluginVersion }: { pluginId: string; pluginVersion?: string }): React.JSX.Element {
  const [state, setState] = useState<LoadState>({ kind: "loading" })
  const [draft, setDraft] = useState<PluginAISettings>()
  const [availableMethods, setAvailableMethods] = useState<Record<string, string[]>>({})
  const [discovering, setDiscovering] = useState<string>()
  const [saving, setSaving] = useState(false)
  const savingRef = useRef(false)
  const generation = useRef(0)
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [error, setError] = useState("")

  useEffect(() => {
    const requestGeneration = ++generation.current
    savingRef.current = false
    setSaving(false)
    const host = window.desktop?.desktopExtensions?.pluginAI
    setState({ kind: "loading" })
    setDraft(undefined)
    setAvailableMethods({})
    setDiscovering(undefined)
    setError("")
    if (!host) {
      setState({ kind: "unsupported" })
      return
    }
    void host({ pluginId }).then(editor => {
      if (generation.current !== requestGeneration) return
      if (pluginVersion && editor.version !== pluginVersion) {
        setState({ kind: "error", message: "插件版本已变化，请重新读取当前授权后再编辑。" })
        return
      }
      setDraft(supportedSettings(editor.settings, editor.capabilities))
      setAvailableMethods(Object.fromEntries(editor.mcp.map(server => [server.server, [...server.methods]])))
      setState({ kind: "ready", editor })
    }, cause => {
      if (generation.current === requestGeneration) setState({ kind: "error", message: errorMessage(cause, "无法读取插件 AI 授权。") })
    })
    return () => { generation.current++ }
  }, [pluginId, pluginVersion, loadAttempt])

  const editor = state.kind === "ready" ? state.editor : undefined
  const unchanged = useMemo(() => !!editor && !!draft &&
    JSON.stringify(supportedSettings(draft, editor.capabilities)) ===
      JSON.stringify(supportedSettings(editor.settings, editor.capabilities)), [draft, editor])

  async function save(next = draft): Promise<boolean> {
    if (!editor || !next || savingRef.current) return false
    const requestGeneration = generation.current
    const host = window.desktop?.desktopExtensions?.pluginAI
    if (!host) {
      setError("当前桌面宿主已不可用，请重新打开插件详情后重试。")
      return false
    }
    savingRef.current = true
    setSaving(true)
    setError("")
    try {
      const saved = await host({ pluginId, revision: editor.revision, settings: supportedSettings(next, editor.capabilities) })
      if (generation.current !== requestGeneration) return false
      setState({ kind: "ready", editor: saved })
      setDraft(supportedSettings(saved.settings, saved.capabilities))
      setAvailableMethods(previous => ({
        ...previous,
        ...Object.fromEntries(saved.mcp.map(server => [server.server, [...server.methods]])),
      }))
      toast.success("AI 授权已保存。")
      return true
    } catch (cause) {
      if (generation.current === requestGeneration) setError(errorMessage(cause, "无法保存插件 AI 授权，请重试。"))
      return false
    } finally {
      if (generation.current === requestGeneration) {
        setSaving(false)
        savingRef.current = false
      }
    }
  }

  async function discover(server: string): Promise<void> {
    if (!editor || discovering) return
    const requestGeneration = generation.current
    const revision = editor.revision
    const host = window.desktop?.desktopExtensions?.pluginAI
    if (!host) {
      setError("当前桌面宿主已不可用，请重新打开插件详情后重试。")
      return
    }
    setDiscovering(server)
    setError("")
    try {
      const result = await host({ pluginId, revision, discover: server })
      if (generation.current !== requestGeneration) return
      setAvailableMethods(previous => ({
        ...previous,
        [server]: [...new Set([...(previous[server] ?? []), ...(result.mcp.find(item => item.server === server)?.methods ?? [])])],
      }))
    } catch (cause) {
      if (generation.current === requestGeneration) setError(errorMessage(cause, "无法查询 MCP 只读方法，请重试。"))
    } finally {
      if (generation.current === requestGeneration) setDiscovering(undefined)
    }
  }

  if (state.kind === "loading") return <section aria-labelledby="plugin-ai-title" className="border-t border-border/60 pt-5">
    <h2 id="plugin-ai-title" className="text-[15px] font-semibold">AI 授权</h2>
    <p role="status" className="mt-3 text-sm text-muted-foreground">正在读取当前授权…</p>
  </section>
  if (state.kind === "unsupported") return <section aria-labelledby="plugin-ai-title" className="border-t border-border/60 pt-5">
    <h2 id="plugin-ai-title" className="text-[15px] font-semibold">AI 授权</h2>
    <p className="mt-3 text-sm text-muted-foreground">仅可在桌面应用中管理 AI 授权。</p>
  </section>
  if (state.kind === "error" || !editor || !draft) return <section aria-labelledby="plugin-ai-title" className="border-t border-border/60 pt-5">
    <h2 id="plugin-ai-title" className="text-[15px] font-semibold">AI 授权</h2>
    <p role="alert" className="mt-3 text-sm text-destructive">{state.kind === "error" ? state.message : "无法读取插件 AI 授权。"}</p>
    <Button className="mt-3" size="sm" variant="outline" onClick={() => setLoadAttempt(value => value + 1)}>
      重试读取
    </Button>
  </section>

  const hasAI = editor.capabilities.model || editor.capabilities.assistant
  const active = draft.modelEnabled || draft.assistantEnabled
  const update = (patch: Partial<PluginAISettings>) => setDraft(previous => previous ? { ...previous, ...patch } : previous)
  const assistantResources = draft.assistantEnabled && editor.capabilities.assistant
  const selectedMcpMethods = new Map((draft.mcp ?? []).map(item => [item.server, item.methods]))
  const availableProjectIds = new Set(editor.projects.map(project => project.projectId))
  const unavailableProjects = (draft.projects ?? []).filter(project =>
    (project.facts || project.memory) && !availableProjectIds.has(project.projectId))
  const projectChoices = [
    ...editor.projects.map(project => ({ ...project, available: true })),
    ...unavailableProjects.map((project, index) => ({
      projectId: project.projectId,
      name: unavailableProjects.length > 1 ? `已不可用项目 ${index + 1}` : "已不可用项目",
      available: false,
    })),
  ]
  const availableMcpServers = new Set(editor.mcp.map(server => server.server))
  const mcpServers = [
    ...editor.mcp.map(server => ({ ...server, available: true })),
    ...(draft.mcp ?? []).filter(server => !availableMcpServers.has(server.server))
      .map(server => ({ server: server.server, methods: server.methods, available: false })),
  ]

  const setProject = (projectId: string, field: "facts" | "memory", checked: boolean) => {
    const projects = new Map((draft.projects ?? []).map(project => [project.projectId, { ...project }]))
    const next = { ...(projects.get(projectId) ?? { projectId }), [field]: checked }
    if (!next.facts && !next.memory) projects.delete(projectId)
    else projects.set(projectId, next)
    update({ projects: [...projects.values()] })
  }

  const setMcpMethod = (server: string, method: string, checked: boolean) => {
    const selections = new Map((draft.mcp ?? []).map(item => [item.server, [...item.methods]]))
    const methods = new Set(selections.get(server) ?? [])
    if (checked) methods.add(method)
    else methods.delete(method)
    if (methods.size) selections.set(server, [...methods])
    else selections.delete(server)
    update({ mcp: [...selections].map(([name, methods]) => ({ server: name, methods })) })
  }

  const revokeAll = () => {
    const cleared: PluginAISettings = { modelEnabled: false, assistantEnabled: false }
    setDraft(cleared)
    void save(cleared)
  }

  return <section aria-labelledby="plugin-ai-title" className="flex flex-col gap-4 border-t border-border/60 pt-5">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div>
        <h2 id="plugin-ai-title" className="text-[15px] font-semibold">AI 授权</h2>
        <p className="mt-1 max-w-2xl text-sm leading-5 text-muted-foreground">
          只开放你勾选的服务和资料。模型调用可能产生费用，资料会提供给此插件的 AI 助手。账号变化或插件更新后需要重新授权。
        </p>
      </div>
      <Button type="button" size="sm" variant="outline" disabled={saving || (!draft.modelEnabled && !draft.assistantEnabled)} onClick={revokeAll}>
        撤销全部授权
      </Button>
    </div>

    {!hasAI ? <p className="text-sm text-muted-foreground">这个插件当前没有可配置的 AI 服务声明。</p> : <>
      <div className="divide-y divide-border/60 border-y border-border/60">
        {editor.capabilities.model && <SettingCheck
          label="允许模型调用"
          description="允许插件直接使用当前配置的模型服务。"
          checked={draft.modelEnabled}
          disabled={saving}
          onChange={modelEnabled => update({ modelEnabled })}
        />}
        {editor.capabilities.assistant && <SettingCheck
          label="允许助手调用"
          description="允许插件建立独立的 AI 助手对话，并使用下方勾选的资料和工具。"
          checked={draft.assistantEnabled}
          disabled={saving}
          onChange={assistantEnabled => update({
            assistantEnabled,
            ...(assistantEnabled ? {} : { profile: undefined, projects: undefined, skills: undefined, tools: undefined, mcp: undefined }),
          })}
        />}
      </div>

      {active && <div className="grid gap-3 sm:grid-cols-2">
        <label className="flex flex-col gap-1 text-sm">
          <span>使用模型</span>
          <select aria-label="选择模型" className="h-8 rounded-lg border border-input bg-background px-2.5 text-sm focus-visible:border-ring focus-visible:outline-none" value={draft.model ?? ""} disabled={saving} onChange={event => update({ model: event.target.value || undefined })}>
            <option value="">跟随当前供应商默认设置</option>
            {editor.models.map(model => <option key={model} value={model}>{model}</option>)}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-sm">
          <span>每日 Token 用量阈值</span>
          <Input aria-label="每日 Token 用量阈值" type="number" min={1} step={1} placeholder="默认 100000" value={draft.dailyTokens ?? ""} disabled={saving} onChange={event => {
            const raw = event.target.value
            update({ dailyTokens: raw ? Number(raw) : undefined })
          }} />
          <span className="text-xs text-muted-foreground">按 UTC 日累计模型报告的用量，达到阈值后停止新请求。最后一次调用可能超出阈值，长文本的实际费用可能明显更高。</span>
        </label>
      </div>}

      {active && editor.capabilities.background && <SettingCheck
          label="允许后台服务"
          description="允许插件后台进程使用已启用的 AI 服务。"
          checked={draft.background === true}
          disabled={saving}
          onChange={background => update({ background })}
      />}

      {assistantResources && <div className="flex flex-col gap-4">
        <div className="flex flex-col gap-2">
          <h3 className="text-sm font-medium">助手可读取的资料</h3>
          <SettingCheck label="读取个人资料" checked={draft.profile === true} disabled={saving} onChange={profile => update({ profile })} />
          {projectChoices.length > 0 && <div className="flex flex-col gap-2">
            <p className="text-sm text-muted-foreground">项目事实与记忆</p>
            {projectChoices.map(project => {
              const selected = draft.projects?.find(item => item.projectId === project.projectId)
              return <div key={project.projectId} className="grid gap-1 border-l border-border/60 pl-3">
                <span className="text-sm">{project.name}</span>
                {!project.available && <p className="text-xs text-muted-foreground">项目不可用，取消已选权限可撤销。</p>}
                <div className="flex flex-wrap gap-x-5 gap-y-1">
                  <SettingCheck label={`读取${project.name}的项目事实`} shortLabel="项目事实" checked={selected?.facts === true} disabled={saving || (!project.available && selected?.facts !== true)} onChange={checked => setProject(project.projectId, "facts", checked)} />
                  <SettingCheck label={`读取${project.name}的项目记忆`} shortLabel="项目记忆" checked={selected?.memory === true} disabled={saving || (!project.available && selected?.memory !== true)} onChange={checked => setProject(project.projectId, "memory", checked)} />
                </div>
              </div>
            })}
          </div>}
          {(editor.skills.length > 0 || !!draft.skills?.length) && <div className="flex flex-col gap-2">
            <p className="text-sm text-muted-foreground">技能</p>
            <div className="flex flex-wrap gap-x-5 gap-y-2">
              {[...new Set([...editor.skills, ...(draft.skills ?? [])])].map(skill => {
                const available = editor.skills.includes(skill)
                const selected = draft.skills?.includes(skill) === true
                return <SettingCheck key={skill} label={`允许使用技能 ${skill}${available ? "" : "（不可用）"}`} shortLabel={`${skill}${available ? "" : "（不可用）"}`} checked={selected} disabled={saving || (!available && !selected)} onChange={checked => {
                const skills = new Set(draft.skills ?? [])
                if (checked) skills.add(skill)
                else skills.delete(skill)
                update({ skills: [...skills] })
              }} />
              })}
            </div>
          </div>}
        </div>

        {(editor.tools.length > 0 || !!draft.tools?.length) && <div className="flex flex-col gap-2">
          <h3 className="text-sm font-medium">只读工具</h3>
          {[...new Set([...(editor.tools ?? []), ...(draft.tools ?? [])])].map(tool => {
            const available = editor.tools.includes(tool)
            const selected = draft.tools?.includes(tool) === true
            return <SettingCheck key={tool} label={`允许只读工具 ${tool}${available ? "" : "（不可用）"}`} shortLabel={`${tool}${available ? "" : "（不可用）"}`} checked={selected} disabled={saving || (!available && !selected)} onChange={checked => update({ tools: checked ? [...new Set([...(draft.tools ?? []), tool])] : (draft.tools ?? []).filter(item => item !== tool) })} />
          })}
        </div>}

        {mcpServers.length > 0 && <div className="flex flex-col gap-2">
          <h3 className="text-sm font-medium">MCP 方法</h3>
          <p className="text-xs text-muted-foreground">查询或保存所选方法时会连接对应服务器。只读标记由服务自行声明，宿主无法保证不会写入。仅授权你信任的服务和方法。</p>
          {mcpServers.map(server => {
            const methods = [...new Set([...(server.methods ?? []), ...(availableMethods[server.server] ?? [])])]
            const chosen = selectedMcpMethods.get(server.server) ?? []
            return <div key={server.server} className="flex flex-col gap-2 border-l border-border/60 pl-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-sm font-medium">{server.server}{server.available ? "" : "（不可用）"}</span>
                <Button type="button" size="sm" variant="ghost" disabled={!server.available || saving || discovering !== undefined} onClick={() => void discover(server.server)}>
                  {discovering === server.server ? "正在查询…" : `查询${server.server}方法`}
                </Button>
              </div>
              {!server.available && <p className="text-xs text-muted-foreground">服务器当前不可用，取消已选方法可撤销授权。</p>}
              {methods.length ? <div className="flex flex-wrap gap-x-5 gap-y-2">{methods.map(method => <SettingCheck key={method} label={`允许 MCP 方法 ${server.server}.${method}`} shortLabel={method} checked={chosen.includes(method)} disabled={saving || (!server.available && !chosen.includes(method))} onChange={checked => setMcpMethod(server.server, method, checked)} />)}</div> : <p className="text-xs text-muted-foreground">尚未选择只读方法。</p>}
            </div>
          })}
        </div>}
      </div>}

      {error && <div className="flex flex-wrap items-center gap-3" role="alert">
        <p className="text-sm text-destructive">{error} 当前已生效的授权未变更。</p>
        <Button type="button" size="sm" variant="ghost" disabled={saving || discovering !== undefined} title="放弃未保存修改并重新读取授权" onClick={() => setLoadAttempt(value => value + 1)}>
          重新读取授权
        </Button>
      </div>}
      {!unchanged && <div className="flex flex-wrap items-center gap-3 border-t border-border/60 pt-3">
        <Button type="button" size="sm" disabled={saving || !isValidQuota(draft.dailyTokens)} onClick={() => void save()}>
          {saving ? "正在保存…" : "保存授权"}
        </Button>
        <span className="text-xs text-muted-foreground">未保存的修改不会生效。</span>
      </div>}
    </>}
  </section>
}

function SettingCheck({ label, shortLabel, description, checked, disabled, onChange }: {
  label: string
  shortLabel?: string
  description?: string
  checked: boolean
  disabled?: boolean
  onChange(value: boolean): void
}): React.JSX.Element {
  return <label className="flex min-h-10 items-center gap-2 py-1 text-sm">
    <Checkbox aria-label={label} checked={checked} disabled={disabled} onCheckedChange={value => onChange(value === true)} />
    <span className="min-w-0">
      {shortLabel ?? label}
      {description && <span className="mt-0.5 block text-xs text-muted-foreground">{description}</span>}
    </span>
  </label>
}

function supportedSettings(settings: PluginAISettings, capabilities: PluginAIEditor["capabilities"]): PluginAISettings {
  const modelEnabled = capabilities.model && settings.modelEnabled
  const assistantEnabled = capabilities.assistant && settings.assistantEnabled
  if (!modelEnabled && !assistantEnabled) return { modelEnabled: false, assistantEnabled: false }
  return {
    modelEnabled,
    assistantEnabled,
    ...(settings.model ? { model: settings.model } : {}),
    ...(settings.dailyTokens ? { dailyTokens: settings.dailyTokens } : {}),
    ...((modelEnabled || assistantEnabled) && capabilities.background && settings.background ? { background: true } : {}),
    ...(assistantEnabled && settings.profile ? { profile: true } : {}),
    ...(assistantEnabled && settings.projects?.some(project => project.facts || project.memory)
      ? { projects: settings.projects.filter(project => project.facts || project.memory) } : {}),
    ...(assistantEnabled && settings.skills?.length ? { skills: [...settings.skills] } : {}),
    ...(assistantEnabled && settings.tools?.length ? { tools: [...settings.tools] } : {}),
    ...(assistantEnabled && settings.mcp?.some(server => server.methods.length)
      ? { mcp: settings.mcp.filter(server => server.methods.length).map(server => ({ server: server.server, methods: [...server.methods] })) } : {}),
  }
}

function isValidQuota(value: number | undefined): boolean {
  return value === undefined || (Number.isSafeInteger(value) && value > 0)
}

function errorMessage(cause: unknown, fallback: string): string {
  return cause instanceof Error && cause.message ? cause.message : fallback
}
