import { useState } from "react"
import {
  useDesktopExtensions,
  entryKey,
} from "@renderer/components/desktop/shell/desktop-extensions/context"
import { Button } from "@renderer/components/ui/button"
import { SettingsRow } from "@renderer/components/desktop/settings-page/shared/settings-group"
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@renderer/components/ui/select"
import { ImagePlus, PanelsTopLeft } from "lucide-react"
import { Switch } from "@renderer/components/ui/switch"
import {
  desktopExtensionKey,
  type DesktopExtensionKey,
  type DesktopStartVisual,
} from "@shared/desktop-extension-types"

type Selection = DesktopStartVisual | null
type Candidate = { value: Selection; title: string; source?: string }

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
  onImport,
}: {
  label: string
  onImport?: () => void
  options: Candidate[]
  selected: Selection
  disabled: boolean
  choose: (option: Selection) => void
}) {
  const current =
    options.find((option) => optionId(option.value) === optionId(selected)) ?? options[0]!
  const groups = new Map<string, Candidate[]>()
  for (const option of options) {
    const source = option.source ?? "内置"
    const group = groups.get(source)
    if (group) group.push(option)
    else groups.set(source, [option])
  }
  return (
    <SettingsRow
      title={label}
      description={current.source}
      titleAction={
        onImport && (
          <Button
            variant="ghost"
            size="sm"
            aria-label="导入本机图片或动画"
            disabled={disabled}
            onClick={onImport}
            className="text-muted-foreground"
          >
            <ImagePlus aria-hidden="true" data-icon="inline-start" />
            导入
          </Button>
        )
      }
      control={
        <Select
          items={options.map((option) => ({ value: optionId(option.value), label: option.title }))}
          value={optionId(current.value)}
          disabled={disabled}
          onValueChange={(id) => {
            const option = options.find((item) => optionId(item.value) === id)
            if (option) choose(option.value)
          }}
        >
          <SelectTrigger aria-label={label} className="w-56 max-w-full">
            <SelectValue className="min-w-0">
              <span className="truncate">{current.title}</span>
            </SelectValue>
          </SelectTrigger>
          <SelectContent align="end" alignItemWithTrigger={false}>
            {Array.from(groups, ([source, choices]) => (
              <SelectGroup key={source}>
                <SelectLabel>{source}</SelectLabel>
                {choices.map((option) => (
                  <SelectItem key={optionId(option.value)} value={optionId(option.value)}>
                    {option.title}
                  </SelectItem>
                ))}
              </SelectGroup>
            ))}
          </SelectContent>
        </Select>
      }
    />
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
        source: entry.pluginDisplayName ?? entry.pluginId,
      }))
  const floating = entries.filter((entry) => entry.placement === "shell.floating")
  return (
    <section aria-label="桌面扩展" className="flex flex-col gap-4">
      <h3 className="font-heading text-lg font-semibold">桌面扩展</h3>
      <div className="divide-y divide-border">
        <CandidateSelect
          label="起始页造型"
          onImport={() => run(host.importVisual)}
          selected={snapshot.prefs.startVisual}
          disabled={busy}
          options={[
            { value: "builtin", title: "内置造型" },
            { value: "hidden", title: "隐藏" },
            ...snapshot.localAssets.map((asset) => ({
              value: { localId: asset.id },
              title: asset.title,
              source: "本机",
            })),
            ...options("start.visual"),
          ]}
          choose={(value) => {
            if (value !== null) run(() => host.save({ kind: "startVisual", value }))
          }}
        />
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
      </div>
      {floating.length > 0 && (
        <section aria-label="浮窗" className="mt-3">
          <h3 className="font-heading text-lg font-semibold">浮窗</h3>
          <div className="mt-2 divide-y divide-border">
            {floating.map((entry) => (
              <SettingsRow
                key={desktopExtensionKey(entry)}
                title={entry.title}
                description={entry.pluginDisplayName ?? entry.pluginId}
                control={
                  <div className="flex items-center gap-3">
                    <label className="flex items-center gap-2 text-xs text-muted-foreground">
                      <Switch
                        aria-label={"重启恢复 " + entry.title}
                        disabled={busy}
                        checked={!!snapshot.prefs.floating[desktopExtensionKey(entry)]?.restore}
                        onCheckedChange={(restore) => {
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
                      <PanelsTopLeft aria-hidden="true" data-icon="inline-start" />
                      打开
                    </Button>
                  </div>
                }
              />
            ))}
          </div>
        </section>
      )}
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </section>
  )
}
