import { toast } from "@renderer/lib/toast"
import { IncompatibleProtocolError, VykorApiError, type PortableSettings, type PortableSettingsPreview } from "@rzx/client"
import { useEffect, useRef, useState } from "react"
import { create } from "zustand"
import { Alert, AlertDescription } from "@renderer/components/ui/alert"
import { Button } from "@renderer/components/ui/button"
import { Field, FieldGroup, FieldLabel } from "@renderer/components/ui/field"
import { Checkbox } from "@renderer/components/ui/checkbox"
import { useSidebarConnection, type SidebarConnection } from "@renderer/stores/desktop-session/sidebar-query"
import { errorMessage } from "../shared/settings-error-message"

const groups = [
  { id: "general", label: "对话与任务偏好" },
  { id: "permission", label: "权限" },
  { id: "memory", label: "自定义指令和记忆偏好" },
  { id: "model", label: "默认模型" },
  { id: "environment", label: "运行环境" },
] as const

type GroupId = (typeof groups)[number]["id"]
type ImportPreview = PortableSettingsPreview & { name: string; connection: SidebarConnection }
type PendingImport = {
  name: string
  value: PortableSettings
  categories: GroupId[]
  sending: boolean
}
const usePendingImports = create<Record<string, PendingImport | undefined>>(() => ({}))

export function ConfigurationSettings({ onImported }: { onImported?: () => void } = {}) {
  const connection = useSidebarConnection()
  const system = connection?.platform?.system
  const [library, setLibrary] = useState<{ connection: SidebarConnection; id: string }>()
  const libraryID = library?.connection === connection ? library?.id : undefined
  const pending = usePendingImports((state) => libraryID ? state[libraryID] : undefined)
  const [selected, setSelected] = useState<GroupId[]>(["general"])
  const [prepared, setPreview] = useState<ImportPreview | null>(null)
  const preview = prepared?.connection === connection && prepared?.libraryID === libraryID ? prepared : null
  const [importGroups, setImportGroups] = useState<GroupId[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const lock = useRef(false)

  useEffect(() => {
    if (!connection?.platform) return
    const { signal } = connection
    void connection.library({ signal }).then((id) => {
      if (!signal.aborted) setLibrary({ connection, id })
    }, (failure) => {
      if (!signal.aborted) setError(errorMessage(failure))
    })
  }, [connection])

  async function run(operation: () => Promise<void>) {
    if (lock.current) return
    lock.current = true
    setBusy(true)
    setError("")
    try {
      await operation()
    } catch (failure) {
      if (!connection?.signal.aborted) setError(errorMessage(failure))
    } finally {
      lock.current = false
      setBusy(false)
    }
  }

  async function exportFile() {
    if (!system || !connection) return
    const { signal } = connection
    const value = await system.exportPortable({ signal })
    signal.throwIfAborted()
    const file = { ...value, groups: Object.fromEntries(selected.map((id) => [id, value.groups[id]])) }
    const path = await window.desktop.configurationSettings.saveFile(file)
    if (path && !signal.aborted) toast.success(`已导出到 ${path}`)
  }

  async function readFile() {
    if (!system || !connection || !libraryID || usePendingImports.getState()[libraryID]) return
    const file = await window.desktop.configurationSettings.readFile()
    connection.signal.throwIfAborted()
    if (!file) return
    const result = await system.previewPortable(file.value, { signal: connection.signal })
    connection.signal.throwIfAborted()
    if (result.libraryID !== libraryID) throw new Error("后台数据已切换，请重新选择文件。")
    setPreview({ ...result, name: file.name, connection })
    setImportGroups(groups.filter(({ id }) => Object.hasOwn(result.value.groups, id)).map(({ id }) => id))
  }

  async function applyImport() {
    if (!system || !connection || !preview || !libraryID || usePendingImports.getState()[libraryID]) return
    const { signal } = connection
    signal.throwIfAborted()
    const request = { name: preview.name, value: preview.value, categories: importGroups, sending: true }
    usePendingImports.setState({ [libraryID]: request })
    try {
      await system.applyPortable({
        libraryID, value: preview.value, categories: importGroups, expected: preview.baseline,
      }, { signal })
      usePendingImports.setState({ [libraryID]: undefined })
      signal.throwIfAborted()
      setPreview(null)
      onImported?.()
      toast.success("已导入，请重新读取设置；运行环境需重启后台。")
    } catch (failure) {
      if (usePendingImports.getState()[libraryID] !== request) throw failure
      setPreview(null)
      if (failure instanceof IncompatibleProtocolError ||
        failure instanceof VykorApiError && [400, 401, 403, 409, 413].includes(failure.status)) {
        usePendingImports.setState({ [libraryID]: undefined })
        throw failure
      }
      usePendingImports.setState({ [libraryID]: { ...request, sending: false } })
    }
  }

  async function checkImport() {
    if (!system || !connection || !libraryID || !pending || pending.sending) return
    const result = await system.previewPortable(pending.value, { signal: connection.signal })
    connection.signal.throwIfAborted()
    if (result.libraryID !== libraryID) throw new Error("请回到原会话库核对配置。")
    if (usePendingImports.getState()[libraryID] !== pending) return
    setPreview({ ...result, name: pending.name, connection })
    setImportGroups(pending.categories)
    usePendingImports.setState({ [libraryID]: undefined })
    toast.info("已读取原会话库的当前配置，请核对所选字段的现值。")
  }

  return (
    <div className="flex flex-col gap-8">
      {error ? (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}
      {!system && !error ? <p role="status">连接后台服务后可迁移配置。</p> : null}
      {pending ? (
        <Alert>
          <AlertDescription>
            {pending.sending ? "正在应用配置。" : "导入结果待核对。请先读取原会话库的当前配置。"}
          </AlertDescription>
        </Alert>
      ) : null}

      <section aria-labelledby="configuration-transfer-heading" className="flex flex-col gap-4">
        <h3 id="configuration-transfer-heading" className="text-sm font-medium">
          配置导入和导出
        </h3>
        <p className="text-sm text-muted-foreground">
          迁移任务与模型设置，不含外观、通知等本机偏好。自定义指令会一并导出，请妥善保管。
        </p>
        <FieldGroup className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {groups.map((group) => (
            <Field key={group.id} orientation="horizontal">
              <Checkbox
                id={`export-${group.id}`}
                disabled={busy}
                checked={selected.includes(group.id)}
                onCheckedChange={(checked) =>
                  setSelected((current) =>
                    checked ? [...current, group.id] : current.filter((id) => id !== group.id)
                  )
                }
              />
              <FieldLabel htmlFor={`export-${group.id}`}>{group.label}</FieldLabel>
            </Field>
          ))}
        </FieldGroup>
        <div className="flex gap-2">
          <Button
            variant="outline"
            disabled={busy || !libraryID || !selected.length}
            onClick={() => void run(exportFile)}
          >
            导出选定配置
          </Button>
          <Button
            variant="outline"
            disabled={busy || !libraryID || pending?.sending}
            onClick={() => void run(pending ? checkImport : readFile)}
          >
            {pending ? "核对导入结果" : "选择导入文件"}
          </Button>
        </div>
        {preview && !pending ? (
          <div className="flex flex-col gap-4">
            <p className="text-sm">导入预览 · {preview.name}</p>
            <FieldGroup>
              {groups.filter(({ id }) => Object.hasOwn(preview.value.groups, id)).map((group) => (
                <Field key={group.id}>
                  <Field orientation="horizontal">
                    <Checkbox
                      id={`import-${group.id}`}
                      disabled={busy}
                      checked={importGroups.includes(group.id)}
                      onCheckedChange={(checked) =>
                        setImportGroups((current) =>
                          checked ? [...current, group.id] : current.filter((id) => id !== group.id)
                        )
                      }
                    />
                    <FieldLabel htmlFor={`import-${group.id}`}>{group.label}</FieldLabel>
                  </Field>
                  <details className="text-sm text-muted-foreground">
                    <summary>查看修改内容</summary>
                    {Object.entries(preview.value.groups[group.id] ?? {}).map(([key, value]) => (
                      <p key={key} className="mt-2 break-words">
                        {key}：{JSON.stringify(preview.baseline.groups[group.id]?.[key] ?? null)} → {JSON.stringify(value)}
                      </p>
                    ))}
                  </details>
                </Field>
              ))}
            </FieldGroup>
            <p className="text-sm text-muted-foreground">
              覆盖所选默认值及权限规则；运行环境需重启后台后生效。
            </p>
            <div className="flex gap-2">
              <Button
                disabled={busy || !importGroups.length}
                onClick={() => void run(applyImport)}
              >
                应用所选配置
              </Button>
              <Button variant="ghost" disabled={busy} onClick={() => setPreview(null)}>
                取消导入
              </Button>
            </div>
          </div>
        ) : null}
      </section>
    </div>
  )
}
