import { useState } from "react"
import {
  ColorPicker,
  ColorPickerArea,
  ColorPickerHexInput,
  ColorPickerHue,
} from "@renderer/components/motion/color-picker"
import { Button } from "@renderer/components/ui/button"
import { Dialog, DialogContent, DialogFooter, DialogTitle } from "@renderer/components/ui/dialog"
import { Input } from "@renderer/components/ui/input"
import { ToggleGroup, ToggleGroupItem } from "@renderer/components/ui/toggle-group"
import { APPEARANCE_SURFACES, resolveAppearanceColors } from "./appearance-colors"
import { normalizeHexColor, type AppearancePreferences } from "./appearance-preferences"

type Colors = AppearancePreferences["colors"]
type Mode = keyof Colors
type Channel = keyof Colors[Mode]

type Props = {
  title: string
  colors: Colors
  presetColors: Colors
  mode: Mode
  accent: AppearancePreferences["accent"]
  names: string[]
  onClose: () => void
  onApply: (colors: Colors) => boolean
  onSaveAs: (name: string, colors: Colors) => boolean
}

const channels = ["background", "foreground"] as const
const labels = { background: "背景色", foreground: "前景色" }

export function ThemeColorDialog({
  title,
  colors,
  presetColors,
  mode: initialMode,
  accent,
  names,
  onClose,
  onApply,
  onSaveAs,
}: Props) {
  const [draft, setDraft] = useState(colors)
  const [mode, setMode] = useState(initialMode)
  const [channel, setChannel] = useState<Channel | null>(null)
  const [name, setName] = useState<string | null>(null)
  const palette = draft[mode]
  const preview = resolveAppearanceColors(accent, mode, palette)
  const original = channel && (presetColors[mode][channel] ?? APPEARANCE_SURFACES[mode][channel])
  const duplicate = name !== null && names.includes(name.trim())

  function changeColor(value: string) {
    const color = normalizeHexColor(value)
    if (channel && color) {
      setDraft((current) => ({
        ...current,
        [mode]: { ...current[mode], [channel]: color },
      }))
    }
  }

  function submit(event: React.FormEvent) {
    event.preventDefault()
    if (name !== null && (!name.trim() || duplicate)) return
    const saved = name === null ? onApply(draft) : onSaveAs(name.trim(), draft)
    if (saved) onClose()
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto">
        <DialogTitle className="pr-8">调整配色 · {title}</DialogTitle>
        <form onSubmit={submit} className="grid gap-3">
          <ToggleGroup
            size="sm"
            variant="outline"
            spacing={0}
            aria-label="编辑模式配色"
            value={[mode]}
            onValueChange={([next]) => {
              if (next === "light" || next === "dark") setMode(next)
            }}
          >
            <ToggleGroupItem type="button" value="light">
              浅色配色
            </ToggleGroupItem>
            <ToggleGroupItem type="button" value="dark">
              深色配色
            </ToggleGroupItem>
          </ToggleGroup>

          <div
            className="flex h-24 overflow-hidden rounded-lg border"
            aria-label="桌面配色预览"
            role="group"
          >
            <div
              aria-hidden="true"
              className="flex w-1/4 flex-col gap-2 px-3 py-4"
              style={{ backgroundColor: preview.shellSolid, color: preview.sidebarForeground }}
            >
              <span className="h-1 w-3/4 rounded-full bg-current/55" />
              <span className="h-1 w-1/2 rounded-full bg-current/30" />
            </div>
            <div
              className="relative flex flex-1 items-center"
              style={{ backgroundColor: preview.background, color: preview.foreground }}
            >
              <button
                type="button"
                aria-label="调整背景色"
                title="调整背景色"
                className="absolute inset-0 cursor-pointer rounded-r-lg focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none focus-visible:ring-inset"
                onClick={() => setChannel("background")}
              />
              <button
                type="button"
                aria-label="调整文字颜色"
                title="调整文字颜色"
                className="relative ml-3 flex cursor-pointer flex-col gap-1.5 rounded-sm px-2 py-1 text-left hover:bg-current/5 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                onClick={() => setChannel("foreground")}
              >
                <span className="font-heading text-2xl leading-none font-semibold">Aa</span>
                <span className="h-1 w-12 rounded-full bg-current/45" />
              </button>
            </div>
          </div>
          <div className="flex gap-2">
            {channels.map((key) => (
              <Button
                type="button"
                key={key}
                size="sm"
                variant={channel === key ? "secondary" : "outline"}
                aria-label={labels[key]}
                aria-pressed={channel === key}
                onClick={() => setChannel(key)}
              >
                <span
                  aria-hidden="true"
                  className="size-3.5 rounded-full border border-black/15"
                  style={{ backgroundColor: palette[key] ?? APPEARANCE_SURFACES[mode][key] }}
                />
                {key === "background" ? "背景" : "文字"}
              </Button>
            ))}
          </div>

          {channel && (
            <ColorPicker
              key={mode + channel}
              aria-label={labels[channel] + "选择器"}
              alpha={false}
              value={palette[channel] ?? APPEARANCE_SURFACES[mode][channel]}
              onValueChange={changeColor}
              className="max-w-none gap-2"
            >
              <ColorPickerArea className="h-24" label="饱和度与亮度" />
              <ColorPickerHue label="色相" />
              <div className="flex items-center justify-between gap-2">
                <ColorPickerHexInput
                  className="max-w-32"
                  id={`appearance-${channel}-color`}
                  aria-label={"自定义" + labels[channel]}
                />
                {original && palette[channel] !== original && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    aria-label={"恢复默认" + labels[channel]}
                    onClick={() => changeColor(original)}
                  >
                    恢复预设色
                  </Button>
                )}
              </div>
            </ColorPicker>
          )}
          {preview.foreground !== (palette.foreground ?? APPEARANCE_SURFACES[mode].foreground) && (
            <p role="status" className="text-xs text-muted-foreground">
              已提高文字对比度，实际文字颜色为 {preview.foreground}。
            </p>
          )}
          {name !== null && (
            <label className="grid gap-1 text-sm">
              主题名称
              <Input
                autoFocus
                maxLength={60}
                aria-label="主题名称"
                aria-invalid={duplicate || undefined}
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
              {duplicate && (
                <span role="status" className="text-xs text-destructive">
                  已有同名主题，请换一个名称。
                </span>
              )}
            </label>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="sm:mr-auto"
              onClick={() => setName(name === null ? "" : null)}
            >
              {name === null ? "另存为我的主题" : "返回调色"}
            </Button>
            <Button type="button" variant="outline" size="sm" onClick={onClose}>
              取消
            </Button>
            <Button type="submit" size="sm" disabled={name !== null && (!name.trim() || duplicate)}>
              {name === null ? "应用" : "保存主题"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
