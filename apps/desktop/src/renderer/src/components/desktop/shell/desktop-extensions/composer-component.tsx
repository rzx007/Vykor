import React, {
  Component,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from "react"
import * as jsxRuntime from "react/jsx-runtime"
import type { DesktopComposerPlacement } from "@vykor/protocol"
import type { DesktopExtensionEntry } from "@shared/desktop-extension-types"
import { toast } from "@renderer/lib/toast"
import { useSessionViews } from "./session-views"

interface DesktopComposerComponentProps {
  sessionId: string
  placement: DesktopComposerPlacement
  insertDraft(text: string): Promise<boolean>
}

// The import map's react and react/jsx-runtime modules re-export the host instances.
Object.assign(globalThis, {
  [Symbol.for("vykor.component.react")]: React,
  [Symbol.for("vykor.component.jsx-runtime")]: jsxRuntime,
})

export function ComposerComponent({
  entry,
  placement,
  sessionId,
  generation,
}: {
  entry: DesktopExtensionEntry
  placement: DesktopComposerPlacement
  sessionId: string
  generation: number
}) {
  const api = window.desktop.desktopExtensions
  const session = useSessionViews()
  const latest = useRef(session)
  useLayoutEffect(() => {
    latest.current = session
  })
  const [widget, setWidget] = useState<{
    View: ComponentType<DesktopComposerComponentProps>
    insertDraft: DesktopComposerComponentProps["insertDraft"]
  } | null>(null)
  const [failed, setFailed] = useState(false)
  const { sourceKey, pluginId, id, packageDigest } = entry
  const canInsert = entry.approvedCapabilities.includes("desktop:composer.insert")
  useLayoutEffect(() => {
    const controller = new AbortController()
    let bindingId: string | undefined
    const signal = controller.signal
    const off = api.onRevoked((event) => {
      if (event.bindingId !== bindingId) return
      controller.abort()
      setFailed(true)
    })
    async function load() {
      const mount = await api.mountComponent({
        key: { sourceKey, pluginId, id },
        sessionId,
        expectedPackageDigest: packageDigest,
        expectedConnectionGeneration: generation,
      })
      if (signal.aborted) {
        await api.release({ bindingId: mount.bindingId })
        return
      }
      bindingId = mount.bindingId
      const module = await import(/* @vite-ignore */ mount.url)
      if (!module.default) throw new Error("组件缺少默认导出")
      if (signal.aborted) return
      setWidget({
        View: module.default,
        async insertDraft(text) {
          const host = latest.current
          if (signal.aborted || host?.sessionId !== sessionId) return false
          if (!canInsert) {
            toast.error("此插件未获准插入草稿")
            return false
          }
          try {
            const action = await api.componentInsert({ bindingId: mount.bindingId, text })
            if (signal.aborted || latest.current?.sessionId !== sessionId) {
              await api.discardSessionAction(action)
              return false
            }
            return await host.handleAction("composer.insert", action, text, signal)
          } catch {
            return false
          }
        },
      })
    }
    void load().catch(() => {
      if (!signal.aborted) setFailed(true)
    })
    return () => {
      controller.abort()
      off()
      if (bindingId) void api.release({ bindingId }).catch(() => {})
    }
  }, [api, sourceKey, pluginId, id, packageDigest, sessionId, generation, canInsert])

  const fallback = (
    <span role="status" className="text-xs text-muted-foreground">
      {entry.title}加载失败
    </span>
  )
  if (failed) return fallback
  if (!widget) return null
  return (
    <ComponentBoundary fallback={fallback}>
      <widget.View sessionId={sessionId} placement={placement} insertDraft={widget.insertDraft} />
    </ComponentBoundary>
  )
}

class ComponentBoundary extends Component<
  { fallback: ReactNode; children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  render() {
    return this.state.failed ? this.props.fallback : this.props.children
  }
}
