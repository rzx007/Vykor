import { useCallback, useEffect, useRef, useState } from "react"
import { IncompatibleProtocolError, VykorApiError, type ManagedGitWorktree, type VykorClient } from "@rzx/client"
import { Button } from "@renderer/components/ui/button"
import { Input } from "@renderer/components/ui/input"
import { Switch } from "@renderer/components/ui/switch"
import { Alert, AlertDescription } from "@renderer/components/ui/alert"
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogCancel,
  AlertDialogAction,
} from "@renderer/components/ui/alert-dialog"
import { useDesktopSessionStore } from "@renderer/stores/desktop-session"
import {
  sidebarQuery,
  useSidebarConnection,
  type SidebarConnection,
} from "@renderer/stores/desktop-session/sidebar-query"
import {
  type GitDetection,
  type GitIdentity,
  type GitPreferences,
  type GitSettingsSnapshot,
} from "@shared/git-settings-types"
import { toast } from "@renderer/lib/toast"
import {
  SettingsGroup,
  SettingsRow,
  SettingsSelect,
  SettingsFoldout,
} from "../shared/settings-group"
import { SettingsStatus } from "../shared/settings-status"
import { errorMessage } from "../shared/settings-error-message"

type GitIdentityTarget = { connection: SidebarConnection; target: string }
type GitIdentityDraft = {
  scope: "global" | "project"
  expected: GitIdentity
  target?: GitIdentityTarget
}

function worktreeSignal(connection: SidebarConnection | undefined, page: AbortSignal | undefined) {
  if (
    !connection?.platform ||
    connection !== sidebarQuery.connection ||
    connection.signal.aborted ||
    !page ||
    page.aborted
  ) return
  return AbortSignal.any([connection.signal, page])
}

export function GitSettings() {
  const projects = useDesktopSessionStore((state) => state.projects)
  const connection = useSidebarConnection()
  const [worktreeSnapshot, setWorktreeSnapshot] = useState<{
    connection: SidebarConnection
    items?: ManagedGitWorktree[]
    error?: string
  }>()
  const worktreeVersion = useRef(0)
  const worktreePage = useRef<AbortSignal>(undefined)
  const [projectId, setProjectId] = useState<string | undefined>()
  const [environment, setEnvironment] = useState<"native" | "wsl">("native")
  const [snapshot, setSnapshot] = useState<(GitSettingsSnapshot & { identityTarget?: GitIdentityTarget }) | null>(null)
  const [draft, setDraft] = useState<GitPreferences | null>(null)
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("")
  const [identityDraft, setIdentityDraft] = useState<GitIdentityDraft | null>(null)
  const identityTarget = snapshot?.identityTarget?.connection === connection && !connection?.signal.aborted
    ? snapshot?.identityTarget : undefined
  const identityEditing = identityDraft && (!identityDraft.target || identityDraft.target === identityTarget)
    ? identityDraft : null
  const [confirmation, setConfirmation] = useState<{
    title?: string
    text: string
    apply(): Promise<void>
  } | null>(null)
  const version = useRef(0),
    locked = useRef(false)
  useEffect(() => {
    const page = new AbortController()
    worktreePage.current = page.signal
    return () => page.abort()
  }, [])
  const refreshWorktrees = useCallback(async (access = connection) => {
    const projects = access?.platform?.projects
    const signal = worktreeSignal(access, worktreePage.current)
    if (!projects || !access || !signal) return
    const request = ++worktreeVersion.current
    const isCurrent = () =>
      !signal.aborted && access === sidebarQuery.connection && request === worktreeVersion.current
    try {
      const items = await projects.listWorktrees({ signal })
      if (!isCurrent()) return
      setWorktreeSnapshot({ connection: access, items })
      return items
    } catch (failure) {
      if (isCurrent()) setWorktreeSnapshot({ connection: access, error: errorMessage(failure) })
      return undefined
    }
  }, [connection])
  const gitSettingsLoaded = snapshot !== null
  useEffect(() => {
    // The local preferences read also imports a legacy Git settings file when present.
    if (gitSettingsLoaded) void refreshWorktrees()
    return () => { worktreeVersion.current += 1 }
  }, [gitSettingsLoaded, refreshWorktrees])
  const worktreeView =
    worktreeSnapshot?.connection === connection && !connection?.signal.aborted
      ? worktreeSnapshot
      : undefined
  const worktrees = worktreeView?.items
  const reload = useCallback(async () => {
    const request = ++version.current
    const signal = worktreeSignal(connection, worktreePage.current)
    const [local, remote] = await Promise.all([
      window.desktop.gitSettings.readLocal(),
      signal && connection?.platform?.projects
        ? connection.platform.projects.gitSettings({ projectId, environment }, { signal }).then(
            value => ({ value, error: "" }), error => ({ value: undefined, error: errorMessage(error) }),
          )
        : undefined,
    ])
    if (request !== version.current || connection !== sidebarQuery.connection) return
    const source = signal?.aborted ? undefined : remote?.value
    setSnapshot(current => ({
      ...local,
      agentGit: { environment, available: false, error: "后台尚未提供此范围的 Git 状态。" },
      agentEnvironmentSource: "后台不可用", identityEnvironment: environment,
      repository: false, projectIdentity: null,
      ...source,
      identityTarget: connection && source?.target
        ? current?.identityTarget?.connection === connection && current.identityTarget.target === source.target
          ? current.identityTarget : { connection, target: source.target }
        : undefined,
      globalIdentity: environment === "native" ? local.globalIdentity : source?.globalIdentity ?? null,
      errors: [...local.errors, ...(source?.errors ?? []), ...(remote?.error ? [remote.error] : [])],
    }))
    setDraft(local.preferences)
    setError("")
  }, [projectId, environment, connection])
  useEffect(() => {
    void reload().catch((failure) => setError(errorMessage(failure)))
    return () => {
      version.current += 1
    }
  }, [reload])
  async function redetect() {
    await reload()
    if (gitSettingsLoaded) await refreshWorktrees()
  }
  async function run(operation: () => Promise<void>, success: string) {
    if (locked.current) return
    locked.current = true
    setBusy(true)
    setError("")
    try {
      await operation()
      if (success) toast.success(success)
      return true
    } catch (failure) {
      setError(errorMessage(failure))
      return false
    } finally {
      locked.current = false
      setBusy(false)
    }
  }
  async function changeWorktree(
    access: SidebarConnection | undefined,
    action: (projects: VykorClient["projects"], signal: AbortSignal) => Promise<void>,
  ) {
    const projects = access?.platform?.projects
    const signal = worktreeSignal(access, worktreePage.current)
    if (!projects || !signal) throw new Error("后台连接已变化，请重新读取独立工作目录。")
    try {
      await action(projects, signal)
    } finally {
      await refreshWorktrees(access)
    }
  }
  async function persistPreference(patch: Partial<GitPreferences>) {
    if (!snapshot) return
    const preferences = await window.desktop.gitSettings.updatePreferences({
      preferences: { ...snapshot.preferences, ...patch },
      expected: snapshot.preferences,
    })
    setSnapshot(current => current && { ...current, preferences })
    setDraft((current) => ({
      ...preferences,
      branchPrefix:
        patch.branchPrefix === undefined
          ? (current?.branchPrefix ?? preferences.branchPrefix)
          : preferences.branchPrefix,
    }))
    const projects = connection?.platform?.projects
    const signal = worktreeSignal(connection, worktreePage.current)
    if (!preferences.autoCleanup || !projects || !signal) return
    const eligible = (await refreshWorktrees(connection))?.filter(item => item.cleanupAllowed)
    if (!eligible?.length) return
    try {
      for (const item of eligible) {
        if (signal.aborted || connection !== sidebarQuery.connection) return
        // Each eligible directory gets one attempt. The final read also reports pending detachment.
        await projects.cleanupWorktree({ id: item.id }, { signal }).catch(() => {})
      }
    } finally {
      await refreshWorktrees(connection)
    }
  }
  async function preference(patch: Partial<GitPreferences>) {
    await run(() => persistPreference(patch), "已保存，新差异面板和任务生效。")
  }
  const prefixDirty = Boolean(
    snapshot && draft && draft.branchPrefix !== snapshot.preferences.branchPrefix
  )
  function selectScope(nextProjectId: string | undefined, nextEnvironment: typeof environment) {
    if (nextProjectId === projectId && nextEnvironment === environment) return
    // 切换后，尚未完成的旧检测不能回填设置。
    version.current += 1
    setSnapshot(null)
    setProjectId(nextProjectId)
    setEnvironment(nextEnvironment)
  }
  function changeProject(next: string) {
    const apply = async () => selectScope(next === "global" ? undefined : next, environment)
    if (prefixDirty) setConfirmation({ text: "切换范围会放弃未保存的分支前缀，是否继续？", apply })
    else void apply()
  }
  async function saveIdentity(
    scope: "global" | "project",
    name: string,
    email: string
  ) {
    const draft = identityEditing
    if (!draft || draft.scope !== scope) return
    const saved = await run(async () => {
      const { expected } = draft
      const edit = { name, email, expectedName: expected.configuredName, expectedEmail: expected.configuredEmail }
      if (!draft.target) {
        const local = await window.desktop.gitSettings.updateLocalIdentity(edit)
        setSnapshot(current => current && { ...current, ...local })
        return
      }
      const { connection: originalConnection, target } = draft.target
      const signal = worktreeSignal(originalConnection, worktreePage.current)
      const projects = originalConnection.platform?.projects
      if (!signal || !projects) throw new Error("后台连接已变化，请重新读取 Git 身份。")
      const selection = { projectId, environment }
      const invalidate = () => setSnapshot(current => current?.identityTarget === draft.target && current
        ? { ...current, identityTarget: undefined, target: undefined, projectIdentity: null,
          globalIdentity: environment === "native" ? current.globalIdentity : null }
        : current)
      const applyReadback = (readback: Awaited<ReturnType<typeof projects.gitSettings>>) => {
        setSnapshot(current => current?.identityTarget === draft.target && current
          ? { ...current, ...readback, globalIdentity: environment === "native" ? current.globalIdentity : readback.globalIdentity }
          : current)
      }
      let next: Awaited<ReturnType<typeof projects.gitSettings>>
      try {
        next = await projects.updateGitIdentity({ ...edit, ...selection, scope, target }, { signal })
      } catch (failure) {
        signal.throwIfAborted()
        if (failure instanceof IncompatibleProtocolError || failure instanceof VykorApiError && failure.status < 500 && failure.status !== 409)
          throw failure
        const readback = await projects.gitSettings(selection, { signal }).catch(() => undefined)
        signal.throwIfAborted()
        if (!readback || readback.target !== target) {
          invalidate()
          throw new Error("提交身份结果待核对，请重新读取原库和目录后再操作。", { cause: failure })
        }
        const saved = scope === "project" ? readback.projectIdentity : readback.globalIdentity
        if (failure instanceof VykorApiError && failure.status === 409 ||
            saved?.configuredName !== name.trim() || saved?.configuredEmail !== email.trim()) {
          applyReadback(readback)
          if (saved?.configuredName !== expected.configuredName || saved.configuredEmail !== expected.configuredEmail)
            setIdentityDraft(current => current === draft ? null : current)
          throw new Error("提交身份已重新读取，请核对当前值后再编辑。", { cause: failure })
        }
        next = readback
      }
      signal.throwIfAborted()
      if (next.target !== target) {
        invalidate()
        throw new Error("原 Git 设置目标已变化，请重新读取。")
      }
      applyReadback(next)
    }, "提交身份已保存。")
    if (saved) setIdentityDraft(current => current === draft ? null : current)
  }
  return (
    <div className="settings-content-column" aria-busy={busy}>
      <header>
        <h1 className="text-xl font-semibold">Git</h1>
        <p className="pb-3 text-xs text-muted-foreground">设置查看差异和执行任务时的默认方式。</p>
      </header>
      <SettingsRow
        title="设置范围"
        control={
          <SettingsSelect
            label="Git 设置范围"
            value={projectId ?? "global"}
            options={[
              { value: "global", label: "用户默认" },
              ...projects.map((project) => ({ value: project.id, label: project.name })),
            ]}
            disabled={busy || !!identityEditing}
            onChange={changeProject}
          />
        }
      />
      {error ? (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}
      <SettingsGroup
        title="Git 可用状态"
        separated
        action={
          <Button
            size="sm"
            variant="ghost"
            disabled={busy || !!identityEditing}
            onClick={() => {
              if (prefixDirty)
                setConfirmation({
                  text: "重新检测会放弃未保存的分支前缀，是否继续？",
                  apply: redetect,
                })
              else void run(redetect, "检测完成。")
            }}
          >
            重新检测
          </Button>
        }
      >
        {!snapshot ? (
          <p role="status" className="py-4 text-sm text-muted-foreground">
            {error ? "Git 设置尚未读取。" : "正在检测 Git…"}
          </p>
        ) : (
          <>
            <Detection label="桌面差异" value={snapshot.desktopGit} />
            <Detection
              label="智能体任务"
              value={snapshot.agentGit}
              source={snapshot.agentEnvironmentSource}
            />
            {snapshot.errors.length ? (
              <div className="py-3 text-xs text-destructive">
                {snapshot.errors.map((item) => (
                  <p key={item}>{item}</p>
                ))}
              </div>
            ) : null}
          </>
        )}
      </SettingsGroup>
      {snapshot && draft ? (
        <>
          <SettingsGroup
            title="差异显示"
            separated
            description="更改自动保存，仅影响新打开的差异面板。"
          >
            <SettingsRow
              title="默认查看范围"
              control={
                <SettingsSelect
                  label="默认查看范围"
                  value={snapshot.preferences.defaultScope}
                  disabled={busy}
                  options={[
                    { value: "uncommitted", label: "全部未提交" },
                    { value: "staged", label: "仅已暂存" },
                    { value: "unstaged", label: "仅未暂存" },
                  ]}
                  onChange={(value) =>
                    void preference({ defaultScope: value as GitPreferences["defaultScope"] })
                  }
                />
              }
            />
            <SettingsRow
              title="显示方式"
              control={
                <SettingsSelect
                  label="显示方式"
                  value={snapshot.preferences.viewMode}
                  disabled={busy}
                  options={[
                    { value: "unified", label: "单栏视图" },
                    { value: "split", label: "左右对照" },
                  ]}
                  onChange={(value) =>
                    void preference({ viewMode: value as GitPreferences["viewMode"] })
                  }
                />
              }
            />
            <SettingsRow
              title="忽略纯空白变化"
              description="不改变文件内容。"
              control={
                <Switch
                  aria-label="忽略纯空白变化"
                  disabled={busy}
                  checked={snapshot.preferences.ignoreWhitespace}
                  onCheckedChange={(value) => void preference({ ignoreWhitespace: value })}
                />
              }
            />
          </SettingsGroup>
          <SettingsGroup title="提交身份" separated>
            <SettingsRow
              title="身份所在环境"
              control={
                <SettingsSelect
                  label="身份所在环境"
                  value={environment}
                  options={[
                    { value: "native", label: "本机 Git" },
                    { value: "wsl", label: "WSL Git" },
                  ]}
                  disabled={busy || !!identityEditing}
                  onChange={(value) => selectScope(projectId, value as typeof environment)}
                />
              }
            />
            <IdentityEditor
              key={`global-${environment}-${projectId}`}
              label="用户全局身份"
              identity={environment === "native" || identityTarget ? snapshot.globalIdentity : null}
              busy={busy}
              editing={identityEditing?.scope === "global"}
              editingLocked={!!identityEditing}
              startEditing={expected => setIdentityDraft({ scope: "global", expected, target: environment === "native" ? undefined : identityTarget })}
              cancel={() => setIdentityDraft(null)}
              save={(name, email) => saveIdentity("global", name, email)}
            />
            {projectId ? (
              identityTarget && snapshot.repository ? (
                <IdentityEditor
                  key={`project-${environment}-${projectId}`}
                  label="项目提交身份"
                  identity={snapshot.projectIdentity}
                  busy={busy}
                  editing={identityEditing?.scope === "project"}
                  editingLocked={!!identityEditing}
                  startEditing={expected => setIdentityDraft({ scope: "project", expected, target: identityTarget })}
                  cancel={() => setIdentityDraft(null)}
                  save={(name, email) => saveIdentity("project", name, email)}
                />
              ) : (
                <p className="py-3 text-xs text-muted-foreground">
                  此项目在所选环境中不是可用的 Git 仓库。
                </p>
              )
            ) : null}
          </SettingsGroup>
          <SettingsGroup title="任务工作目录" separated>
            <SettingsRow
              title="新任务默认位置"
              description="独立目录让任务在不同分支执行，创建失败不会改用原目录。"
              control={
                <SettingsSelect
                  label="新任务默认位置"
                  value={snapshot.preferences.defaultTaskLocation}
                  disabled={busy}
                  options={[
                    { value: "current", label: "当前项目目录" },
                    { value: "worktree", label: "独立工作目录" },
                  ]}
                  onChange={(value) =>
                    void preference({
                      defaultTaskLocation: value as GitPreferences["defaultTaskLocation"],
                    })
                  }
                />
              }
            />
          </SettingsGroup>
          <SettingsFoldout title="高级选项" id="git-advanced">
            <SettingsGroup title="独立目录设置" separated>
              <SettingsRow
                title="新建分支前缀"
                labelFor="git-branch-prefix"
                control={
                  <div className="flex items-center gap-2">
                    <Input
                      id="git-branch-prefix"
                      className="w-40"
                      placeholder="例如 task/"
                      value={draft.branchPrefix}
                      disabled={busy}
                      onChange={(event) => setDraft({ ...draft, branchPrefix: event.target.value })}
                    />
                    {prefixDirty ? (
                      <>
                        <Button
                          size="sm"
                          disabled={busy}
                          onClick={() => void preference({ branchPrefix: draft.branchPrefix })}
                        >
                          保存
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={busy}
                          onClick={() =>
                            setDraft({ ...draft, branchPrefix: snapshot.preferences.branchPrefix })
                          }
                        >
                          取消
                        </Button>
                      </>
                    ) : null}
                  </div>
                }
              />
              <SettingsRow title="目录位置" description="新任务使用后台管理的任务目录。" control={null} />
              {snapshot.preferences.worktreeRoot && (
                <SettingsRow title="历史目录位置" description={snapshot.preferences.worktreeRoot} control={null} />
              )}
              <SettingsRow
                title="自动清理已结束目录"
                description="仅清理任务已结束、无未提交改动且成果已保留或明确放弃的目录。"
                control={
                  <Switch
                    aria-label="自动清理已结束目录"
                    checked={snapshot.preferences.autoCleanup}
                    disabled={busy}
                    onCheckedChange={(value) => {
                      if (value)
                        setConfirmation({
                          title: "启用独立目录自动清理？",
                          text: "开启后自动清理满足安全条件的已结束任务目录。未提交改动、活动任务和未确认成果不会清理，Git 分支保留。",
                          apply: () => persistPreference({ autoCleanup: true }),
                        })
                      else void preference({ autoCleanup: false })
                    }}
                  />
                }
              />
            </SettingsGroup>
            <SettingsGroup title={worktrees ? `独立工作目录（${worktrees.length}）` : "独立工作目录"}>
              {!connection?.platform || connection.signal.aborted ? (
                <p className="text-sm text-muted-foreground">连接后台后可读取和清理独立工作目录。</p>
              ) : worktreeView?.error ? (
                <p className="text-sm text-destructive">独立目录状态不可用：{worktreeView.error}</p>
              ) : !worktrees ? (
                <p className="text-sm text-muted-foreground">正在读取独立工作目录…</p>
              ) : worktrees.length === 0 ? (
                <p className="text-sm text-muted-foreground">没有 Vykor 管理的独立工作目录。</p>
              ) : (
                worktrees.map((item) => (
                  <div key={item.id} className="space-y-2 border-b border-border py-3 text-sm">
                    <p>
                      {projects.find((project) => project.id === item.projectId)?.name ??
                        item.projectPath}{" "}
                      · {item.task ?? "未绑定任务"}
                    </p>
                    <p className="font-mono text-xs break-all">
                      {item.branch} · {item.path}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {item.bytes === null
                        ? "占用未知"
                        : `${(item.bytes / 1024 / 1024).toFixed(1)} MB`}{" "}
                      · {item.reason}
                    </p>
                    <div className="flex gap-2">
                      {!item.directoryRemoved && !item.disposable && !item.preserved && !item.active && item.dirty === false && (
                        <Button
                          variant="ghost"
                          disabled={busy}
                          onClick={() =>
                            setConfirmation({
                              text: `确认 ${item.path} 的分支成果可以删除？此标记允许清理独立工作目录；分支会保留。`,
                              apply: () => changeWorktree(connection, (projects, signal) =>
                                projects.setWorktreeDisposable({ id: item.id, disposable: true }, { signal })),
                            })
                          }
                        >
                          明确允许清理
                        </Button>
                      )}
                      <Button
                        variant="ghost"
                        disabled={busy || !item.cleanupAllowed}
                        onClick={() =>
                          setConfirmation({
                            text: item.directoryRemoved
                              ? `${item.path} 已经清理，重试只刷新会话绑定；不会删除目录或 Git 分支。`
                              : `清理 ${item.path}？已确认任务结束、没有未提交改动，${item.preserved ? "成果已保留" : "已明确允许删除"}。Git 分支保留。`,
                            apply: () => changeWorktree(connection, (projects, signal) =>
                              projects.cleanupWorktree({ id: item.id }, { signal })),
                          })
                        }
                      >
                        {item.directoryRemoved ? "刷新绑定" : "清理目录"}
                      </Button>
                    </div>
                  </div>
                ))
              )}
            </SettingsGroup>
          </SettingsFoldout>
        </>
      ) : null}
      <AlertDialog
        open={confirmation !== null}
        onOpenChange={(open) => {
          if (!open && !busy) setConfirmation(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{confirmation?.title ?? "确认 Git 操作"}</AlertDialogTitle>
            <AlertDialogDescription>{confirmation?.text}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>取消</AlertDialogCancel>
            <AlertDialogAction
              disabled={busy}
              onClick={() => {
                const current = confirmation
                setConfirmation(null)
                if (current) void run(current.apply, "操作已完成。")
              }}
            >
              确认
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
function Detection({
  label,
  value,
  source,
}: {
  label: string
  value: GitDetection
  source?: string
}) {
  return (
    <div>
      <SettingsRow
        title={label}
        description={
          value.available
            ? `${value.environment === "wsl" ? `WSL · ${value.distribution ?? "系统默认发行版"}` : "本机"} · ${value.version?.replace("git version ", "") ?? "版本未知"}${source ? ` · ${source}` : ""}`
            : (value.error ?? "未检测到 Git。")
        }
        control={
          <SettingsStatus tone={value.available ? "success" : "error"}>
            {value.available ? "可用" : "不可用"}
          </SettingsStatus>
        }
      />
      {value.executable ? (
        <details className="mt-2 text-xs text-muted-foreground">
          <summary className="cursor-pointer">查看执行路径</summary>
          <p className="mt-2 break-all">{value.executable}</p>
        </details>
      ) : null}
    </div>
  )
}
function IdentityEditor({
  label,
  identity,
  busy,
  save,
  startEditing,
  cancel,
  editing,
  editingLocked,
}: {
  label: string
  identity: GitIdentity | null
  busy: boolean
  save(name: string, email: string): Promise<void>
  startEditing(expected: GitIdentity): void
  cancel(): void
  editing: boolean
  editingLocked: boolean
}) {
  const [name, setName] = useState(""),
    [email, setEmail] = useState("")
  return (
    <div className="py-3">
      <SettingsRow
        title={label}
        description={
          identity
            ? `${identity.name.value || "未配置姓名"} · ${identity.email.value || "未配置邮箱"}`
            : "身份暂不可读取，请先检查 Git 状态。"
        }
        control={
          identity && !editing ? (
            <Button
              size="sm"
              variant="ghost"
              disabled={busy || editingLocked}
              onClick={() => {
                setName(identity.configuredName)
                setEmail(identity.configuredEmail)
                startEditing(identity)
              }}
            >
              编辑
            </Button>
          ) : null
        }
      />
      {identity && editing ? (
        <div className="flex flex-col gap-3">
          <SettingsRow
            title="提交姓名"
            labelFor={`${label}-name`}
            control={
              <Input
                id={`${label}-name`}
                className="w-56"
                value={name}
                placeholder="提交时显示的姓名"
                disabled={busy}
                onChange={(event) => setName(event.target.value)}
              />
            }
          />
          <SettingsRow
            title="提交邮箱"
            labelFor={`${label}-email`}
            control={
              <Input
                id={`${label}-email`}
                className="w-56"
                type="email"
                value={email}
                placeholder="name@example.com"
                disabled={busy}
                onChange={(event) => setEmail(event.target.value)}
              />
            }
          />
          <div className="flex justify-end gap-2">
            <Button
              size="sm"
              disabled={busy || !name.trim() || !email.trim()}
              onClick={() => void save(name, email)}
            >
              保存身份
            </Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={cancel}>
              取消
            </Button>
          </div>
        </div>
      ) : identity ? (
        <details className="mt-2 text-xs text-muted-foreground">
          <summary className="cursor-pointer">来源与配置详情</summary>
          <p className="mt-2 break-all">姓名来源：{identity.name.source}</p>
          <p className="mt-1 break-all">邮箱来源：{identity.email.source}</p>
        </details>
      ) : null}
    </div>
  )
}
