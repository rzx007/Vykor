import { createElement, useEffect, useState } from "react"

const duration = 25 * 60 * 1000
const sessions = new Map()

export default function FocusTimer({ sessionId }) {
  const [timer, setTimer] = useState(() => sessions.get(sessionId) ?? { remaining: duration })
  const [now, setNow] = useState(Date.now)
  const remaining = timer.until ? Math.max(0, timer.until - now) : timer.remaining
  const running = Boolean(timer.until && remaining > 0)
  useEffect(() => {
    if (!running) return
    const id = setInterval(() => setNow(Date.now()), 500)
    return () => clearInterval(id)
  }, [running])

  function toggle() {
    const time = Date.now()
    const next = running
      ? { remaining: Math.max(0, timer.until - time) }
      : { until: time + (remaining || duration) }
    sessions.set(sessionId, next)
    setNow(time)
    setTimer(next)
  }

  const seconds = Math.ceil(remaining / 1000)
  const label = running ? "暂停专注计时" : "开始专注计时"
  return createElement("button", {
    type: "button",
    title: label,
    "aria-label": label,
    className: "rounded-md px-1 text-xs tabular-nums text-muted-foreground",
    onClick: toggle,
  }, (running ? "Ⅱ " : "▷ ") + Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0"))
}
