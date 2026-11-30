import { useEffect, useState } from "react"
import { Link } from "@tanstack/react-router"
import { Button } from "@renderer/components/ui/button"
import { Input } from "@renderer/components/ui/input"
import { Switch } from "@renderer/components/ui/switch"
import { Field, FieldGroup, FieldTitle } from "@renderer/components/ui/field"
import { desktopExtensionKey, type DesktopExtensionEntry } from "@shared/desktop-extension-types"
import { useDesktopExtensions } from "../../shell/desktop-extensions/context"
import { ExtensionFrame } from "../../shell/desktop-extensions/frame"

export const extensionSettingsAnchor = (id: string) => "desktop-plugin-" + id
export function PluginSettingsLink({ pluginId, close }: { pluginId: string; close: () => void }) {
  const catalog = useDesktopExtensions()?.snapshot
  if (
    !catalog?.online ||
    (!Object.hasOwn(catalog.settingsByPlugin, pluginId) &&
      !catalog.entries.some((e) => e.pluginId === pluginId && e.placement === "settings.extension"))
  )
    return null
  return (
    <Link
      to="/settings/$section"
      params={{ section: "extensions" }}
      hash={extensionSettingsAnchor(pluginId)}
      onClick={close}
      className="text-sm text-primary underline"
    >
      扩展设置
    </Link>
  )
}

export function DesktopPluginSettings() {
  const host = useDesktopExtensions()
  const [opened, setOpened] = useState("")
  const [error, setError] = useState("")
  const catalog = host?.snapshot
  useEffect(() => {
    if (opened && !catalog?.entries.some(entry => entry.placement === "settings.extension" && desktopExtensionKey(entry) === opened)) setOpened("")
  }, [catalog, opened])
  const plugins = new Map<string, DesktopExtensionEntry[]>()
  if (catalog?.online) {
    for (const pluginId of Object.keys(catalog.settingsByPlugin)) plugins.set(pluginId, [])
    for (const entry of catalog.entries) {
      if (entry.placement !== "settings.extension") continue
      const views = plugins.get(entry.pluginId)
      if (views) views.push(entry)
      else plugins.set(entry.pluginId, [entry])
    }
  }
  const save = async (
    pluginId: string,
    id: string,
    value: string | boolean | number
  ) => {
    try {
      setError("")
      await host!.save({ kind: "setting", pluginId, id, value })
    } catch {
      setError("设置未保存，请检查输入后重试。")
    }
  }
  if (!catalog || !plugins.size)
    return <p className="text-sm text-muted-foreground">已启用的插件没有提供设置。</p>
  return (
    <div className="flex flex-col gap-6">
      {Array.from(plugins, ([pluginId, views]) => {
        const fields = Object.hasOwn(catalog.settingsByPlugin, pluginId) ? catalog.settingsByPlugin[pluginId] : []
        const values = catalog.prefs.pluginSettings?.[pluginId] ?? {}
        return (
          <section
            key={JSON.stringify([catalog.sourceKey, pluginId])}
            id={extensionSettingsAnchor(pluginId)}
            className="flex flex-col gap-4"
          >
            <h2 className="font-medium">{pluginId}</h2>
            <FieldGroup>
              {fields.map((field) => {
                const value = values[field.id] ?? field.default
                return (
                  <Field key={field.id} orientation="responsive">
                    <FieldTitle>{field.title}</FieldTitle>
                    {field.type === "boolean" ? (
                      <Switch
                        aria-label={field.title}
                        checked={value === true}
                        onCheckedChange={(checked) => void save(pluginId, field.id, checked)}
                      />
                    ) : field.type === "enum" ? (
                      <select
                        className="rounded-lg border bg-background p-1.5 text-sm"
                        aria-label={field.title}
                        value={String(value)}
                        onChange={(ev) => void save(pluginId, field.id, ev.target.value)}
                      >
                        {field.options?.map((option) => (
                          <option key={option}>{option}</option>
                        ))}
                      </select>
                    ) : (
                      <Input
                        key={String(value)}
                        aria-label={field.title}
                        className="max-w-64"
                        type={field.type === "number" ? "number" : "text"}
                        defaultValue={String(value)}
                        onBlur={(ev) => {
                          if (ev.target.value === String(value)) return
                          const next =
                            field.type === "number" ? ev.target.valueAsNumber : ev.target.value
                          if (typeof next === "number" && !Number.isFinite(next)) {
                            ev.target.value = String(value)
                            setError("请输入有效数字。")
                            return
                          }
                          void save(pluginId, field.id, next)
                        }}
                      />
                    )}
                  </Field>
                )
              })}
            </FieldGroup>
            {views.map((view) => {
              const key = desktopExtensionKey(view),
                active = key === opened
              return (
                <div key={key}>
                  <Button variant="outline" onClick={() => setOpened(active ? "" : key)}>
                    {(active ? "关闭 " : "打开 ") + view.title}
                  </Button>
                  {active && (
                    <div className="mt-3 h-80 overflow-hidden rounded-lg border">
                      <ExtensionFrame entry={view} onClose={() => setOpened("")} />
                    </div>
                  )}
                </div>
              )
            })}
          </section>
        )
      })}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </div>
  )
}
