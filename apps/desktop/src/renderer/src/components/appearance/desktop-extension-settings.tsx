import { useState } from "react"
import {
  useDesktopExtensions,
  entryKey,
} from "@renderer/components/desktop/shell/desktop-extensions/context"
import { Button } from "@renderer/components/ui/button"
import { Field, FieldGroup, FieldTitle } from "@renderer/components/ui/field"
import {
  desktopExtensionKey,
  type DesktopExtensionKey,
  type DesktopStartVisual,
} from "@shared/desktop-extension-types"

type Selection = DesktopStartVisual | null
type Candidate = { value: Selection; title: string }

function optionId(value: Selection): string {
  if (value === null) return "default"
  if (typeof value === "string") return value
  return "localId" in value ? "local:" + value.localId : desktopExtensionKey(value)
}

function CandidateSelect({
  label,
  options,
  selected,
  disabled,
  choose,
}: {
  label: string
  options: Candidate[]
  selected: Selection
  disabled: boolean
  choose: (option: Selection) => void
}) {
  const hasSelection = options.some((option) => optionId(option.value) === optionId(selected))
  return (
    <Field orientation="responsive">
      <FieldTitle>{label}</FieldTitle>
      <select
        aria-label={label}
        disabled={disabled}
        value={optionId(hasSelection ? selected : options[0]!.value)}
        className="h-8 max-w-full rounded-lg border bg-background px-2 text-sm focus-visible:ring-2 focus-visible:ring-ring"
        onChange={(event) => {
          const option = options.find((option) => optionId(option.value) === event.target.value)
          if (option) choose(option.value)
        }}
      >
        {options.map((option) => (
          <option key={optionId(option.value)} value={optionId(option.value)}>
            {option.title}
          </option>
        ))}
      </select>
    </Field>
  )
}

export function DesktopExtensionSettings() {
  const host = useDesktopExtensions()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const snapshot = host?.snapshot
  if (!host || !snapshot) return null
  const run = (action: () => Promise<void>) => {
    if (busy) return
    setBusy(true)
    setError("")
    void action()
      .catch((reason) => setError(reason instanceof Error ? reason.message : String(reason)))
      .finally(() => setBusy(false))
  }
  const entries = snapshot.online ? snapshot.entries : []
  const options = (placement: string): Candidate[] =>
    entries
      .filter((entry) => entry.placement === placement)
      .map((entry) => ({
        value: entryKey(entry),
        title: entry.title,
      }))
  const floating = entries.filter((entry) => entry.placement === "shell.floating")
  return (
    <section aria-label="桌面扩展" className="flex flex-col gap-4">
      <h3 className="text-[15px] font-semibold">桌面扩展</h3>
      <FieldGroup>
        <CandidateSelect
          label="起始页造型"
          selected={snapshot.prefs.startVisual}
          disabled={busy}
          options={[
            { value: "builtin", title: "内置造型" },
            { value: "hidden", title: "隐藏" },
            ...snapshot.localAssets.map((asset) => ({
              value: { localId: asset.id },
              title: asset.title,
            })),
            ...options("start.visual"),
          ]}
          choose={(value) => {
            if (value !== null) run(() => host.save({ kind: "startVisual", value }))
          }}
        />
        <div>
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => run(host.importVisual)}
          >
            导入本机图片或动画
          </Button>
        </div>
        {(["theme", "brand"] as const).map((kind) => (
          <CandidateSelect
            key={kind}
            label={kind === "theme" ? "插件主题" : "应用内品牌"}
            selected={snapshot.prefs[kind]}
            disabled={busy}
            options={[
              { value: null, title: "内置默认" },
              ...options(kind === "theme" ? "appearance.theme" : "shell.brand"),
            ]}
            choose={(value) =>
              run(() => host.save({ kind, value: value as DesktopExtensionKey | null }))
            }
          />
        ))}
        {floating.length > 0 && (
          <div className="space-y-2">
            <h4 className="text-sm font-medium">浮窗</h4>
            {floating.map((entry) => (
              <div
                key={desktopExtensionKey(entry)}
                className="flex flex-wrap items-center gap-3 text-sm"
              >
                <span className="min-w-0 flex-1 truncate">{entry.title}</span>
                <label className="flex items-center gap-2 text-xs text-muted-foreground">
                  <input
                    type="checkbox"
                    aria-label={"重启恢复 " + entry.title}
                    disabled={busy}
                    checked={!!snapshot.prefs.floating[desktopExtensionKey(entry)]?.restore}
                    onChange={(event) => {
                      const restore = event.target.checked
                      run(() => host.save({ kind: "floating", key: entryKey(entry), restore }))
                    }}
                  />
                  重启恢复
                </label>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  aria-label={"打开浮窗 " + entry.title}
                  onClick={() => run(() => host.open(entry))}
                >
                  打开
                </Button>
              </div>
            ))}
          </div>
        )}
      </FieldGroup>
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </section>
  )
}
