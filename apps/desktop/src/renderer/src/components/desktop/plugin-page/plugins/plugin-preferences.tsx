import { useEffect, useState } from "react"
import { ChevronDown } from "lucide-react"
import { Button } from "@renderer/components/ui/button"
import { Input } from "@renderer/components/ui/input"
import { Switch } from "@renderer/components/ui/switch"
import { SettingsSelect, SettingsRow } from "../../settings-page/shared/settings-group"
import {
  desktopExtensionKey,
  type DesktopExtensionEntry,
  type DesktopExtensionSnapshot,
} from "@shared/desktop-extension-types"
import { useDesktopExtensions, type ExtensionHost } from "../../shell/desktop-extensions/context"
import { ExtensionFrame } from "../../shell/desktop-extensions/frame"

export function PluginPreferences({ pluginId }: { pluginId: string }) {
  const host = useDesktopExtensions()
  const catalog = host?.snapshot
  if (!host || !catalog?.online) return null
  const views = catalog.entries.filter(
    (entry) => entry.pluginId === pluginId && entry.placement === "settings.extension"
  )
  const fields = Object.hasOwn(catalog.settingsByPlugin, pluginId)
    ? catalog.settingsByPlugin[pluginId]
    : []
  if (!fields.length && !views.length) return null
  return (
    <PreferenceForm
      key={JSON.stringify([catalog.sourceKey, pluginId])}
      pluginId={pluginId}
      views={views}
      fields={fields}
      values={catalog.prefs.pluginSettings?.[pluginId] ?? {}}
      saveChange={host.save}
    />
  )
}

function PreferenceForm({
  pluginId,
  views,
  fields,
  values,
  saveChange,
}: {
  pluginId: string
  views: DesktopExtensionEntry[]
  fields: DesktopExtensionSnapshot["settingsByPlugin"][string]
  values: Record<string, boolean | string | number>
  saveChange: ExtensionHost["save"]
}) {
  const [opened, setOpened] = useState("")
  const [error, setError] = useState("")
  useEffect(() => {
    if (opened && !views.some((entry) => desktopExtensionKey(entry) === opened)) setOpened("")
  }, [views, opened])
  const save = async (id: string, value: string | boolean | number) => {
    try {
      setError("")
      await saveChange({ kind: "setting", pluginId, id, value })
    } catch {
      setError("设置未保存，请检查输入后重试。")
    }
  }
  return (
    <section
      id={"desktop-plugin-" + pluginId}
      aria-label="插件偏好"
      className="flex flex-col gap-4"
    >
      <h2 className="font-heading text-lg font-semibold">插件偏好</h2>
      <div className="divide-y divide-border">
        {fields.map((field) => {
          const value = values[field.id] ?? field.default
          return (
            <SettingsRow
              key={field.id}
              title={field.title}
              control={
                field.type === "boolean" ? (
                  <Switch
                    aria-label={field.title}
                    checked={value === true}
                    onCheckedChange={(checked) => void save(field.id, checked)}
                  />
                ) : field.type === "enum" ? (
                  <SettingsSelect
                    label={field.title}
                    value={String(value)}
                    options={(field.options ?? []).map((option) => ({
                      value: option,
                      label: option,
                    }))}
                    onChange={(next) => void save(field.id, next)}
                  />
                ) : (
                  <Input
                    key={String(value)}
                    aria-label={field.title}
                    className={
                      field.type === "number"
                        ? "w-24 max-w-full text-right tabular-nums"
                        : "w-56 max-w-full"
                    }
                    type={field.type === "number" ? "number" : "text"}
                    defaultValue={String(value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && !event.nativeEvent.isComposing)
                        event.currentTarget.blur()
                    }}
                    onBlur={(ev) => {
                      if (ev.target.value === String(value)) return
                      const next =
                        field.type === "number" ? ev.target.valueAsNumber : ev.target.value
                      if (typeof next === "number" && !Number.isFinite(next)) {
                        ev.target.value = String(value)
                        setError("请输入有效数字。")
                        return
                      }
                      void save(field.id, next)
                    }}
                  />
                )
              }
            />
          )
        })}
      </div>
      {views.map((view) => {
        const key = desktopExtensionKey(view),
          active = key === opened
        return (
          <div key={key}>
            <Button
              variant="ghost"
              aria-expanded={active}
              aria-controls={active ? "view-" + key : undefined}
              aria-label={(active ? "关闭 " : "打开 ") + view.title}
              className="min-h-11 w-full justify-between gap-4 px-2 text-left"
              onClick={() => setOpened(active ? "" : key)}
            >
              {view.title}
              <ChevronDown aria-hidden="true" className={active ? "rotate-180" : undefined} />
            </Button>
            {active && (
              <div id={"view-" + key} className="mt-2 h-80 overflow-hidden rounded-lg border">
                <ExtensionFrame entry={view} onClose={() => setOpened("")} />
              </div>
            )}
          </div>
        )
      })}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </section>
  )
}
