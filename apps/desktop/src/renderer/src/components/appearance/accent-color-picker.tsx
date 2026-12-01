import { Pipette } from "lucide-react"
import {
  ColorPicker,
  ColorPickerArea,
  ColorPickerContent,
  ColorPickerHexInput,
  ColorPickerHue,
  ColorPickerTrigger,
} from "@renderer/components/motion/color-picker"
import { ToggleGroup, ToggleGroupItem } from "@renderer/components/ui/toggle-group"
import { cn } from "@renderer/lib/utils"
import { ACCENT_PRESET_COLORS } from "./appearance-colors"
import {
  normalizeHexColor,
  type AccentPresetId,
  type AppearancePreferences,
} from "./appearance-preferences"

const presets: { id: AccentPresetId; name: string }[] = [
  { id: "neutral", name: "中性" },
  { id: "blue", name: "蓝色" },
  { id: "violet", name: "紫色" },
  { id: "terracotta", name: "陶红" },
  { id: "green", name: "绿色" },
]

function matchingPreset(color: string) {
  return presets.find(({ id }) => ACCENT_PRESET_COLORS[id] === color)
}

const choiceStyle =
  "h-8 gap-1.5 rounded-full border border-transparent px-2.5 text-sm hover:bg-muted aria-pressed:border-border aria-pressed:bg-muted"

export function AccentColorPicker({
  color,
  onChange,
}: {
  color: `#${string}`
  onChange: (accent: AppearancePreferences["accent"]) => void
}) {
  const selected = matchingPreset(color)
  return (
    <div role="group" aria-label="强调色" className="flex flex-wrap items-center gap-1">
      <ToggleGroup
        aria-label="预设强调色"
        spacing={1}
        className="flex-wrap"
        value={selected ? [selected.id] : []}
        onValueChange={([id]) => {
          const preset = presets.find((item) => item.id === id)
          if (preset) onChange({ kind: "preset", id: preset.id })
        }}
      >
        {presets.map(({ id, name }) => (
          <ToggleGroupItem key={id} value={id} aria-label={name + "强调色"} className={choiceStyle}>
            <span
              aria-hidden="true"
              className="size-3.5 rounded-full ring-1 ring-black/10 ring-inset"
              style={{ backgroundColor: ACCENT_PRESET_COLORS[id] }}
            />
            {name}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
      <ColorPicker
        aria-label="自定义强调色"
        value={color}
        alpha={false}
        onValueChange={(value) => {
          const hex = normalizeHexColor(value)
          if (!hex) return
          const preset = matchingPreset(hex)
          onChange(preset ? { kind: "preset", id: preset.id } : { kind: "custom", value: hex })
        }}
      >
        <ColorPickerTrigger
          aria-label="自定义强调色选色板"
          aria-pressed={!selected}
          className={cn(
            choiceStyle,
            "bg-transparent font-medium [&>span:first-child]:size-3.5",
            selected && "[&>span:first-child]:hidden"
          )}
        >
          {selected && <Pipette aria-hidden="true" className="size-3.5" />}
          自定义
        </ColorPickerTrigger>
        <ColorPickerContent aria-label="自定义强调色选择器" align="end">
          <ColorPickerArea label="自定义强调色饱和度和亮度" />
          <ColorPickerHue label="自定义强调色色相" />
          <ColorPickerHexInput aria-label="自定义强调色色值" />
        </ColorPickerContent>
      </ColorPicker>
    </div>
  )
}
