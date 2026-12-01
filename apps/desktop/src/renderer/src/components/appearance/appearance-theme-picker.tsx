import { useId, useState } from "react"
import { Button } from "@renderer/components/ui/button"
import { Input } from "@renderer/components/ui/input"
import { Palette, Undo2 } from "lucide-react"
import { Dialog, DialogContent, DialogFooter, DialogTitle } from "@renderer/components/ui/dialog"
import { DropdownMenuItem } from "@renderer/components/ui/dropdown-menu"
import { desktopExtensionKey, type DesktopExtensionEntry } from "@shared/desktop-extension-types"
import { entryKey, useDesktopExtensions } from "../desktop/shell/desktop-extensions/context"
import { APPEARANCE_SURFACES, resolveAppearanceColors } from "./appearance-colors"
import { useAppearance } from "./appearance-provider"
import { AppearanceChoice, AppearanceChoiceMenu, AppearanceChoices } from "./appearance-choice"
import { ThemeColorDialog } from "./theme-color-dialog"
import { MIST_COLORS } from "./extension-theme"
import {
  DEFAULT_APPEARANCE_PREFERENCES,
  normalizeHexColor,
  type AppearancePalette,
  type AppearancePreferences,
  type PersonalTheme,
  type ThemeSelection,
} from "./appearance-preferences"

type Mode = "light" | "dark"
type Colors = AppearancePreferences["colors"]
type Preset = {
  selection: ThemeSelection
  title: string
  source: string
  colors: Colors
  personal?: PersonalTheme
  uiFont?: PersonalTheme["uiFont"]
  codeFont?: PersonalTheme["codeFont"]
}

function selectionId(value: ThemeSelection) {
  if (value === null) return "default"
  if (value === "mist") return "mist"
  return "personalId" in value ? "personal:" + value.personalId : desktopExtensionKey(value)
}

function pluginPreset(entry: DesktopExtensionEntry): Preset {
  const palette = (mode: Mode) => ({
    background: normalizeHexColor(entry.colors?.[mode]?.background ?? ""),
    foreground: normalizeHexColor(entry.colors?.[mode]?.foreground ?? ""),
  })
  return {
    selection: entryKey(entry),
    title: entry.title,
    source: "插件 · " + (entry.pluginDisplayName ?? entry.pluginId),
    colors: { light: palette("light"), dark: palette("dark") },
    uiFont: entry.uiFont,
    codeFont: entry.codeFont,
  }
}

function PalettePreview({
  palette,
  mode,
  accent,
}: {
  palette: AppearancePalette
  mode: Mode
  accent: AppearancePreferences["accent"]
}) {
  const { background, foreground } = resolveAppearanceColors(accent, mode, palette)
  return (
    <div
      aria-hidden="true"
      className="flex h-full w-full overflow-hidden rounded-sm text-left"
      style={{ backgroundColor: background, color: foreground }}
    >
      <div className="flex w-1/4 flex-col gap-1.5 border-r border-current/15 bg-current/5 p-2">
        <i className="h-1 w-full rounded-full bg-current/55" />
        <i className="h-1 w-2/3 rounded-full bg-current/30" />
      </div>
      <div className="flex flex-1 flex-col justify-center gap-1.5 px-3">
        <span className="font-heading text-lg leading-none font-semibold">Aa</span>
        <i className="h-1 w-3/4 rounded-full bg-current/35" />
      </div>
    </div>
  )
}

const defaultPreset: Preset = {
  selection: null,
  title: "默认",
  source: "内置",
  colors: DEFAULT_APPEARANCE_PREFERENCES.colors,
}

type ThemeUndo =
  | { kind: "switch"; previous: ThemeSelection; colors: Colors; next: string }
  | { kind: "delete"; theme: PersonalTheme; index: number; activeOverrides: Colors | null }

function paletteOverrides(colors: Colors, base: Colors): Colors {
  const diff = (mode: Mode, key: keyof AppearancePalette) =>
    colors[mode][key] === (base[mode][key] ?? APPEARANCE_SURFACES[mode][key])
      ? null
      : colors[mode][key]
  const palette = (mode: Mode) => ({
    background: diff(mode, "background"),
    foreground: diff(mode, "foreground"),
  })
  return { light: palette("light"), dark: palette("dark") }
}

export function AppearanceThemePicker() {
  const { preferences, patchPreferences, resolvedTheme } = useAppearance()
  const catalog = useDesktopExtensions()?.snapshot
  const group = useId()
  const [editing, setEditing] = useState(false)
  const [rename, setRename] = useState<{ id: string; name: string } | null>(null)
  const [undo, setUndo] = useState<ThemeUndo | null>(null)
  const savedThemes = preferences.personalThemes ?? []
  const options: Preset[] = [
    defaultPreset,
    { selection: "mist", title: "雾青", source: "内置", colors: MIST_COLORS },
    ...savedThemes.map((t) => ({
      ...t,
      personal: t,
      selection: { personalId: t.id },
      title: t.name,
      source: "我的主题",
    })),
    ...(catalog?.online
      ? catalog.entries.filter((e) => e.placement === "appearance.theme").map(pluginPreset)
      : []),
  ]
  const selection = preferences.palettePreset
  const activeId = selectionId(selection)
  const selected = options.find((option) => selectionId(option.selection) === activeId)
  const current = selected ?? defaultPreset
  const overrides = preferences.colors
  const paletteFor = (mode: Mode, custom = overrides): AppearancePalette => ({
    background:
      custom[mode].background ??
      current.colors[mode].background ??
      APPEARANCE_SURFACES[mode].background,
    foreground:
      custom[mode].foreground ??
      current.colors[mode].foreground ??
      APPEARANCE_SURFACES[mode].foreground,
  })
  const colors = { light: paletteFor("light"), dark: paletteFor("dark") }
  const actualOverrides = paletteOverrides(colors, current.colors)
  const adjusted = Object.values(actualOverrides).some(
    (palette) => palette.background || palette.foreground
  )
  const nameTaken =
    rename && savedThemes.some((t) => t.id !== rename.id && t.name === rename.name.trim())

  function selectTheme(next: ThemeSelection, personalThemes?: PersonalTheme[]) {
    if (
      !patchPreferences({
        ...(personalThemes && { personalThemes }),
        palettePreset: next,
        colors: defaultPreset.colors,
      })
    )
      return false
    setUndo({ kind: "switch", previous: selection, colors, next: selectionId(next) })
    return true
  }

  function restoreSwitch() {
    if (undo?.kind !== "switch" || undo.next !== activeId) return
    const available = options.find(
      (option) => selectionId(option.selection) === selectionId(undo.previous)
    )
    const previous = available ?? defaultPreset
    // A plugin's base palette can change while a different theme is in use.
    if (
      patchPreferences({
        palettePreset: previous.selection,
        colors: paletteOverrides(undo.colors, previous.colors),
      })
    ) {
      setUndo(null)
    }
  }

  function removeTheme(theme: PersonalTheme) {
    const active =
      selection &&
      selection !== "mist" &&
      "personalId" in selection &&
      selection.personalId === theme.id
    if (
      patchPreferences({
        personalThemes: savedThemes.filter((t) => t.id !== theme.id),
        ...(active && { palettePreset: null, colors: defaultPreset.colors }),
      })
    ) {
      setUndo({
        kind: "delete",
        theme,
        index: savedThemes.indexOf(theme),
        activeOverrides: active ? overrides : null,
      })
    }
  }

  function restoreDeletion() {
    if (undo?.kind !== "delete") return
    const personalThemes = savedThemes.slice()
    personalThemes.splice(undo.index, 0, undo.theme)
    if (
      patchPreferences({
        personalThemes,
        ...(undo.activeOverrides &&
          selection === null && {
            palettePreset: { personalId: undo.theme.id },
            colors: undo.activeOverrides,
          }),
      })
    )
      setUndo(null)
  }

  return (
    <section
      id="appearance.theme"
      tabIndex={-1}
      aria-label="主题"
      className="flex min-w-0 flex-col gap-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-heading text-lg font-semibold">主题</h2>
        <div className="appearance-section-actions flex flex-wrap items-center gap-1">
          {undo?.kind === "switch" && undo.next === activeId && (
            <Button
              size="sm"
              shape="pill"
              variant="ghost"
              aria-label="撤销主题切换"
              onClick={restoreSwitch}
            >
              <Undo2 aria-hidden="true" data-icon="inline-start" />
              撤销切换
            </Button>
          )}
          <Button variant="ghost" shape="pill" size="sm" onClick={() => setEditing(true)}>
            <Palette aria-hidden="true" data-icon="inline-start" />
            调整配色
          </Button>
        </div>
      </div>
      <AppearanceChoices label="主题预设">
        {options.map((option) => {
          const id = selectionId(option.selection)
          const active = id === activeId
          const personal = option.personal
          return (
            <AppearanceChoice
              key={id}
              name={group}
              selected={active}
              title={option.title}
              source={option.source}
              detail={active && adjusted ? "已调整" : undefined}
              onSelect={() => selectTheme(option.selection)}
              preview={
                <PalettePreview
                  mode={resolvedTheme}
                  accent={preferences.accent}
                  palette={active ? colors[resolvedTheme] : option.colors[resolvedTheme]}
                />
              }
              actions={
                personal && (
                  <AppearanceChoiceMenu label={`管理主题 ${personal.name}`}>
                    <DropdownMenuItem
                      onClick={() => setRename({ id: personal.id, name: personal.name })}
                    >
                      重命名
                    </DropdownMenuItem>
                    <DropdownMenuItem variant="destructive" onClick={() => removeTheme(personal)}>
                      删除
                    </DropdownMenuItem>
                  </AppearanceChoiceMenu>
                )
              }
            />
          )
        })}
      </AppearanceChoices>
      {!selected && (
        <p className="text-xs text-muted-foreground">所选主题当前不可用，正在使用默认配色。</p>
      )}
      {undo?.kind === "delete" && (
        <div role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
          <span>
            已删除「{undo.theme.name}」{undo.activeOverrides && "，已切换到默认主题"}
          </span>
          <Button size="sm" variant="ghost" onClick={restoreDeletion}>
            撤销删除
          </Button>
        </div>
      )}
      {editing && (
        <ThemeColorDialog
          title={current.title}
          colors={colors}
          presetColors={{
            light: paletteFor("light", defaultPreset.colors),
            dark: paletteFor("dark", defaultPreset.colors),
          }}
          mode={resolvedTheme}
          accent={preferences.accent}
          names={savedThemes.map((t) => t.name)}
          onClose={() => setEditing(false)}
          onApply={(draft) => {
            if (!patchPreferences({ colors: paletteOverrides(draft, current.colors) })) return false
            setUndo(null)
            return true
          }}
          onSaveAs={(name, draft) => {
            const title = name.trim()
            if (!title || savedThemes.some((t) => t.name === title)) return false
            const theme = {
              id: crypto.randomUUID(),
              name: title,
              colors: draft,
              uiFont: current.uiFont,
              codeFont: current.codeFont,
            }
            return selectTheme({ personalId: theme.id }, [...savedThemes, theme])
          }}
        />
      )}
      {rename && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) setRename(null)
          }}
        >
          <DialogContent className="sm:max-w-xs">
            <DialogTitle>重命名主题</DialogTitle>
            <form
              className="grid gap-3"
              onSubmit={(e) => {
                e.preventDefault()
                const name = rename.name.trim()
                if (
                  name &&
                  !nameTaken &&
                  patchPreferences({
                    personalThemes: savedThemes.map((t) =>
                      t.id === rename.id ? { ...t, name } : t
                    ),
                  })
                ) {
                  if (undo?.kind === "delete" && undo.theme.name === name) setUndo(null)
                  setRename(null)
                }
              }}
            >
              <Input
                autoFocus
                aria-label="主题名称"
                maxLength={60}
                value={rename.name}
                onChange={(e) => setRename({ ...rename, name: e.target.value })}
              />
              {nameTaken && (
                <p role="status" className="text-xs text-muted-foreground">
                  已有同名个人主题。
                </p>
              )}
              <DialogFooter>
                <Button type="button" variant="ghost" size="sm" onClick={() => setRename(null)}>
                  取消
                </Button>
                <Button type="submit" size="sm" disabled={!rename.name.trim() || !!nameTaken}>
                  保存名称
                </Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      )}
    </section>
  )
}
