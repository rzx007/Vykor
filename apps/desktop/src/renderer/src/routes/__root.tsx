import { PluginAppsProvider } from "@renderer/components/desktop/shell/plugin-apps/provider"
import { DesktopExtensionsProvider } from "@renderer/components/desktop/shell/desktop-extensions/provider"
import { openWorkbench } from "@renderer/components/desktop/layout/main-layout/workbench-navigation"
import { useEffect } from "react"
import {
  createRootRoute,
  Outlet,
  useNavigate,
  useRouter,
  useRouterState,
} from "@tanstack/react-router"
import { markStartupOverlayReady } from "@renderer/startup-overlay"
import { toast } from "@renderer/lib/toast"
import { VykorApiError } from "@rzx/client"

import { shouldAttachDesktopSessionEvents } from "@renderer/components/desktop/shell/desktop-session-path"
import { DesktopToastHost } from "@renderer/components/desktop/shell/desktop-toast-host"
import { ScopedOperationError } from "@renderer/components/desktop/conversation-page/session/scoped-operation-errors"
import { useDesktopSessionStore } from "@renderer/stores/desktop-session"
import { sidebarQuery, type SidebarConnection } from "@renderer/stores/desktop-session/sidebar-query"
import { selectAppOperationError } from "@renderer/stores/desktop-session/selectors"
import { ComputerInteractionProvider } from "@renderer/components/desktop/tools/computer/computer-interaction"

export const Route = createRootRoute({
  component: DesktopRoot,
})

function waitForStartupConnection(signal: AbortSignal): Promise<SidebarConnection | undefined> {
  return new Promise((resolve) => {
    const finish = () => {
      detach()
      signal.removeEventListener("abort", finish)
      resolve(signal.aborted ? undefined : sidebarQuery.connection)
    }
    const detach = sidebarQuery.subscribe(() => {
      if (sidebarQuery.connection) finish()
    })
    signal.addEventListener("abort", finish, { once: true })
  })
}

function DesktopRoot(): React.JSX.Element {
  const navigate = useNavigate()
  const router = useRouter()
  const routeReady = useRouterState({
    select: (state) => state.status === "idle" && !state.isLoading,
  })
  const pathname = useRouterState({ select: (state) => state.location.pathname })
  const sessionEventsEnabled = shouldAttachDesktopSessionEvents(pathname)
  const appOperationError = useDesktopSessionStore(selectAppOperationError)

  useEffect(() => {
    if (!sessionEventsEnabled) return
    const lifetime = new AbortController()
    let clickGeneration = 0
    let navigationGeneration = 0
    let startupConnection: Promise<SidebarConnection | undefined> | undefined
    const detachNavigation = router.subscribe("onBeforeNavigate", () => {
      navigationGeneration += 1
    })
    const detachClick = window.desktop?.tray?.onNotificationClick?.((sessionId, libraryID) => {
      const click = ++clickGeneration
      const navigation = navigationGeneration
      const location = router.history.location
      // 查询期间的新点击、页面选择或卸载，都撤销旧通知打开页面的资格。
      const isCurrent = (): boolean =>
        !lifetime.signal.aborted &&
        click === clickGeneration &&
        navigation === navigationGeneration &&
        location === router.history.location
      void (async () => {
        let connection = sidebarQuery.connection
        const isCurrentConnection = (): boolean =>
          isCurrent() && (!connection || connection === sidebarQuery.connection && !connection.signal.aborted)
        try {
          if (!connection) {
            const store = useDesktopSessionStore.getState()
            // 让首次启动完成会话恢复；另起列表刷新会提前废弃这次启动。
            startupConnection ??= (store.loadStatus === "loading"
              ? waitForStartupConnection(AbortSignal.any([lifetime.signal, AbortSignal.timeout(15_000)]))
              : store.refreshSidebar().then(() => sidebarQuery.connection)
            ).finally(() => { startupConnection = undefined })
            connection = await startupConnection
            if (!isCurrent()) return
            if (!connection) throw new Error("Scoped connection unavailable")
          }
          const currentLibrary = connection.libraryID ?? await connection.library()
          if (!isCurrentConnection() || currentLibrary !== libraryID) return
          const session = await connection.readSession(sessionId)
          if (!isCurrentConnection()) return
          if (!session) {
            toast.info("通知对应的会话已删除。", "原会话不可用，未打开其他任务。")
            return
          }
          if (session.id !== sessionId) throw new Error("Notification session changed")
          await navigate({ to: "/conversation/$sessionId", params: { sessionId } })
        } catch (error) {
          if (!isCurrentConnection()) return
          if (error instanceof VykorApiError && error.status === 403) {
            toast.info("通知对应的会话已删除或当前授权不可用。", "原会话不可用，未打开其他任务。")
          } else {
            toast.error("无法打开通知对应的会话。", "请检查后台连接后重试。")
          }
        }
      })()
    })
    return () => {
      lifetime.abort()
      detachClick?.()
      detachNavigation()
    }
  }, [navigate, router, sessionEventsEnabled])

  useEffect(() => {
    // effect 在页面提交后执行；数据返回、项目检查、会话恢复及重定向均不能提前撤掉遮罩。
    if (routeReady) markStartupOverlayReady()
  }, [routeReady])

  const contents = (
    <>
      <ComputerInteractionProvider>
        <Outlet />
      </ComputerInteractionProvider>
      <DesktopToastHost />
      {appOperationError ? (
        <div className="fixed inset-x-4 top-4 z-50 mx-auto w-full max-w-190">
          <ScopedOperationError error={appOperationError} />
        </div>
      ) : null}
    </>
  )
  return <PluginAppsProvider>
    {sessionEventsEnabled
      ? <DesktopExtensionsProvider pathname={pathname} onOpenWorkbench={(key, generation) => openWorkbench(router, key, generation)}>{contents}</DesktopExtensionsProvider>
      : contents}
  </PluginAppsProvider>
}
