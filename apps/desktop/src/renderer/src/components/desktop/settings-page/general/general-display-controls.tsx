import { useEffect, useState } from "react"
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@renderer/components/ui/select"
import { Switch } from "@renderer/components/ui/switch"
import { useAppearance } from "@renderer/components/appearance/appearance-provider"
import { useSidebarConnection } from "@renderer/stores/desktop-session/sidebar-query"
import {
  isDesktopLinkOpeningMode,
  type DesktopLinkOpeningMode,
} from "@shared/settings-types"
import { errorMessage } from "../shared/settings-error-message"

export function LinkOpeningModeControl(): React.JSX.Element {
  const [mode, setMode] = useState<DesktopLinkOpeningMode>("ask")
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const labels = { ask: "每次询问", builtin: "Vykor 内置浏览器", system: "系统默认浏览器" }

  useEffect(() => {
    let alive = true
    void window.desktop.settings
      .getLinkOpeningMode()
      .then(
        (value) => {
          if (alive) setMode(isDesktopLinkOpeningMode(value) ? value : "ask")
        },
        (failure) => {
          if (alive) setError(errorMessage(failure))
        }
      )
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [])

  async function update(next: DesktopLinkOpeningMode) {
    if (loading || saving || next === mode) return
    const previous = mode
    setMode(next)
    setSaving(true)
    setError(null)
    try {
      setMode(await window.desktop.settings.updateLinkOpeningMode({ linkOpeningMode: next }))
    } catch (failure) {
      setMode(previous)
      setError(errorMessage(failure))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="flex flex-col items-end gap-1.5">
      <Select
        value={mode}
        disabled={loading || saving}
        onValueChange={(value) => {
          if (isDesktopLinkOpeningMode(value)) void update(value)
        }}
      >
        <SelectTrigger aria-label="消息链接打开方式" className="min-w-44">
          <SelectValue>{labels[mode]}</SelectValue>
        </SelectTrigger>
        <SelectContent>
          <SelectGroup>
            {Object.entries(labels).map(([value, label]) => (
              <SelectItem key={value} value={value}>
                {label}
              </SelectItem>
            ))}
          </SelectGroup>
        </SelectContent>
      </Select>
      {error ? (
        <p role="alert" className="text-ui-caption max-w-56 text-right text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  )
}

export function ReasoningVisibilityControl(): React.JSX.Element {
  const connection = useSidebarConnection()
  const system = connection?.platform?.system
  const signal = connection?.signal
  const [enabled, setEnabled] = useState(false)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    setEnabled(false)
    setError(null)
    if (!system || !signal) {
      setLoading(false)
      return
    }
    setLoading(true)
    let cancelled = false
    void system
      .preferences({ signal })
      .then((snapshot) => {
        if (!cancelled && !signal.aborted) setEnabled(snapshot.showReasoning)
      })
      .catch((loadError: unknown) => {
        if (!cancelled && !signal.aborted) setError(errorMessage(loadError))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [system, signal])

  const update = (next: boolean): void => {
    if (saving || next === enabled || !system || !signal || signal.aborted) return
    const previous = enabled
    setEnabled(next)
    setSaving(true)
    setError(null)
    void system
      .updatePreferences({ showReasoning: next }, { signal })
      .then((snapshot) => { if (!signal.aborted) setEnabled(snapshot.showReasoning) })
      .catch((saveError: unknown) => {
        if (signal.aborted) return
        setEnabled(previous)
        setError(errorMessage(saveError))
      })
      .finally(() => setSaving(false))
  }

  return (
    <div className="flex flex-col items-end gap-1.5">
      <Switch
        aria-label="思考过程"
        checked={enabled}
        disabled={!system || loading || saving}
        onCheckedChange={update}
      />
      {error ? (
        <p role="alert" className="text-ui-caption max-w-56 text-right text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  )
}

export function ThemePreferenceControl() {
  const { preferences, setPreference } = useAppearance()
  const [error, setError] = useState("")
  const labels = { system: "跟随系统", light: "浅色", dark: "深色" }
  return (
    <div className="flex flex-col items-end gap-1.5">
      <Select
        value={preferences.theme}
        onValueChange={(value) => {
          if (value !== "system" && value !== "light" && value !== "dark") return
          setError(setPreference("theme", value) ? "" : "主题保存失败，请重新选择。")
        }}
      >
        <SelectTrigger aria-label="界面主题" className="min-w-36">
          <SelectValue>{labels[preferences.theme]}</SelectValue>
        </SelectTrigger>
        <SelectContent>
          <SelectGroup>
            {Object.entries(labels).map(([value, label]) => (
              <SelectItem key={value} value={value}>
                {label}
              </SelectItem>
            ))}
          </SelectGroup>
        </SelectContent>
      </Select>
      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  )
}

export function BrowserDeveloperControl() {
  const [enabled, setEnabled] = useState<boolean | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  useEffect(() => {
    let alive = true
    void window.desktop.settings.snapshot().then(
      (value) => {
        if (alive) setEnabled(value.browserDeveloperMode)
      },
      (failure) => {
        if (alive) setError(errorMessage(failure))
      }
    )
    return () => {
      alive = false
    }
  }, [])
  async function update(next: boolean) {
    if (enabled === null || busy) return
    setBusy(true)
    setError("")
    try {
      setEnabled(
        (await window.desktop.settings.updateBrowserDeveloperMode({ enabled: next }))
          .browserDeveloperMode
      )
    } catch (failure) {
      setError(errorMessage(failure))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="flex flex-col items-end gap-1.5">
      <Switch
        id="general-browser-developer"
        aria-label="浏览器开发者模式"
        checked={enabled === true}
        disabled={enabled === null || busy}
        onCheckedChange={(next) => void update(next)}
      />
      {error ? (
        <p role="alert" className="max-w-64 text-right text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  )
}
