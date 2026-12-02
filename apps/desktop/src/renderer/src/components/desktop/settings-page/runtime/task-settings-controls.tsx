import { toast } from "@renderer/lib/toast"
import { useEffect, useState } from "react"
import { Button } from "@renderer/components/ui/button"
import { Input } from "@renderer/components/ui/input"
import { Switch } from "@renderer/components/ui/switch"
import type { SettingsPreferences } from "@rzx/client"
import { useSidebarConnection } from "@renderer/stores/desktop-session/sidebar-query"
import { errorMessage } from "../shared/settings-error-message"

export function AutoReviewControl() {
  const connection = useSidebarConnection()
  const system = connection?.platform?.system
  const signal = connection?.signal
  const [mode, setMode] = useState<"off" | "risk_based" | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  useEffect(() => {
    setMode(null)
    setError("")
    if (!system || !signal) return
    let alive = true
    void system.preferences({ signal }).then(
      (value) => {
        if (alive && !signal.aborted) setMode(value.autoReview.mode)
      },
      (failure) => {
        if (alive && !signal.aborted) setError(errorMessage(failure))
      }
    )
    return () => {
      alive = false
    }
  }, [system, signal])
  async function update(enabled: boolean) {
    if (mode === null || busy || !system || !signal || signal.aborted) return
    setBusy(true)
    setError("")
    try {
      const next = await system.updatePreferences(
        { autoReview: { mode: enabled ? "risk_based" : "off" }, expectedAutoReviewMode: mode },
        { signal }
      )
      if (!signal.aborted) setMode(next.autoReview.mode)
    } catch (failure) {
      if (!signal.aborted) setError(errorMessage(failure))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="flex flex-col items-end gap-1.5">
      <Switch
        id="auto-review-mode"
        aria-label="完成后自动检查"
        disabled={mode === null || busy}
        checked={mode === "risk_based"}
        onCheckedChange={(enabled) => void update(enabled)}
      />
      {error ? (
        <p role="alert" className="max-w-64 text-right text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  )
}

export function TaskLimitControl() {
  const connection = useSidebarConnection()
  const system = connection?.platform?.system
  const signal = connection?.signal
  const [snapshot, setSnapshot] = useState<SettingsPreferences | null>(null)
  const [value, setValue] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  function accept(next: SettingsPreferences) {
    if (next.maxTurns === null) throw new Error("后台未返回有效的任务轮数，请重新读取。")
    setSnapshot(next)
    setValue(String(next.maxTurns))
  }
  useEffect(() => {
    setSnapshot(null)
    setValue("")
    setError("")
    if (!system || !signal) return
    let alive = true
    void system.preferences({ signal }).then((next) => {
      if (alive && !signal.aborted) accept(next)
    }).catch((failure) => {
      if (alive && !signal.aborted) setError(errorMessage(failure))
    })
    return () => {
      alive = false
    }
  }, [system, signal])
  async function save() {
    if (!snapshot?.maxTurnsEditable || snapshot.maxTurns === null || busy || !system || !signal || signal.aborted) return
    if (!Number.isSafeInteger(Number(value)) || Number(value) < 0 || Number(value) > 1000) {
      setError("请输入 0–1000 的整数，留空或 0 表示不限制。")
      return
    }
    setBusy(true)
    setError("")
    try {
      const next = await system.updatePreferences({
        maxTurns: Number(value),
        expectedMaxTurns: snapshot.maxTurns,
      }, { signal })
      signal.throwIfAborted()
      accept(next)
      toast.success("已保存，后续任务生效。")
    } catch (failure) {
      if (!signal.aborted) setError(errorMessage(failure))
    } finally {
      setBusy(false)
    }
  }
  async function reread() {
    if (busy || !system || !signal || signal.aborted) return
    setBusy(true)
    setError("")
    try {
      const next = await system.preferences({ signal })
      if (!signal.aborted) accept(next)
    } catch (failure) {
      if (!signal.aborted) setError(errorMessage(failure))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="flex flex-col items-end gap-1.5">
      <div className="flex items-center gap-2">
        <Input
          id="general-max-turns"
          aria-label="任务轮数上限"
          type="number"
          min={0}
          max={1000}
          placeholder="不限制"
          className="w-24"
          value={value}
          disabled={!snapshot?.maxTurnsEditable || busy}
          onChange={(event) => setValue(event.target.value)}
        />
        <Button
          size="sm"
          variant="outline"
          disabled={!snapshot?.maxTurnsEditable || busy || Number(value) === snapshot?.maxTurns}
          onClick={() => void save()}
        >
          保存
        </Button>
      </div>
      {error ? (
        <div className="flex max-w-72 items-center gap-2">
          <p role="alert" className="text-right text-xs text-destructive">
            {error}
          </p>
          {system ? (
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void reread()}>
              重新读取
            </Button>
          ) : null}
        </div>
      ) : snapshot && !snapshot.maxTurnsEditable ? (
        <p className="max-w-72 text-right text-xs text-muted-foreground">
          {snapshot.maxTurnsReason ?? "当前后台未提供任务轮数设置，请重新连接后台。"}
        </p>
      ) : null}
    </div>
  )
}
