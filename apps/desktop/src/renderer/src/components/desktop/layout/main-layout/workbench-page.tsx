import { useLayoutEffect, useState } from "react"
import { useRouter, useRouterState } from "@tanstack/react-router"
import { X } from "lucide-react"
import { Button } from "@renderer/components/ui/button"
import {
  desktopExtensionKey,
  type DesktopExtensionEntry,
} from "@shared/desktop-extension-types"
import { useDesktopExtensions } from "../../shell/desktop-extensions/context"
import { ExtensionFrame } from "../../shell/desktop-extensions/frame"
import { ExtensionReloadDialog } from "../../shell/desktop-extensions/reload-dialog"
import { closeWorkbench } from "./workbench-navigation"

export function WorkbenchPage({ contributionKey }: { contributionKey: string }) {
  const router = useRouter()
  const routeConnection = useRouterState({
    select: (state) => {
      const history = state.location.state
      return "workbenchConnection" in history ? history.workbenchConnection : undefined
    },
  })
  const host = useDesktopExtensions()!
  const { snapshot, catalogError } = host
  const [opened, setOpened] = useState<{
    entry: DesktopExtensionEntry
    generation: number
  } | null>(null)
  const [bindingId, setBindingId] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const live = snapshot?.entries.find(
    (entry) =>
      entry.sourceKey === snapshot.sourceKey &&
      entry.placement === "main.page" &&
      desktopExtensionKey(entry) === contributionKey
  )
  const online = !!snapshot?.online && !catalogError
  const expected = opened?.generation ?? routeConnection
  const differentConnection =
    snapshot &&
    ((expected !== undefined && expected !== snapshot.connectionGeneration) ||
      (opened && opened.entry.sourceKey !== snapshot.sourceKey))
  const close = () => closeWorkbench(router, contributionKey)

  useLayoutEffect(() => {
    if (differentConnection || (online && !live)) {
      closeWorkbench(router, contributionKey)
    } else if (online && live && !opened) {
      const generation = snapshot.connectionGeneration
      setOpened({ entry: live, generation })
      // Direct links acquire their connection when the first verified catalog arrives.
      if (routeConnection === undefined)
        void router.navigate({
          to: "/workbench/$contributionKey",
          params: { contributionKey },
          replace: true,
          state: (previous) => ({ ...previous, workbenchConnection: generation }),
        })
    }
  }, [
    online,
    live,
    differentConnection,
    opened,
    snapshot,
    router,
    contributionKey,
    routeConnection,
  ])

  const catalogFailure = (
    <div role="status" className="m-auto grid justify-items-center gap-3">
      <span>无法读取工作台目录</span>
      {opened && <span>工作台已暂停，恢复连接后可继续编辑。</span>}
      <Button variant="outline" onClick={host.refreshCatalog}>
        重试
      </Button>
    </div>
  )
  if (!opened && (catalogError || (snapshot && !online))) return catalogFailure
  if (!opened || differentConnection || (online && !live))
    return (
      <p role="status" className="m-auto">
        正在读取工作台…
      </p>
    )

  return (
    <section
      id="desktop-workbench"
      tabIndex={-1}
      aria-label={opened.entry.title}
      className="flex min-h-0 min-w-0 flex-1 flex-col outline-none"
    >
      <header className="flex shrink-0 items-center gap-2 border-b px-4 py-2">
        <h1 className="mr-auto truncate text-sm font-semibold">{opened.entry.title}</h1>
        {online && live && bindingId && snapshot.reloadRequiredBindings.includes(bindingId) && (
          <ExtensionReloadDialog
            key={JSON.stringify([live.version, live.packageDigest])}
            title="重新加载工作台"
            pageTitle={opened.entry.title}
            trigger={
              <Button variant="outline" size="sm">
                {live.packageDigest === opened.entry.packageDigest ? "重新加载工作台" : "加载新版本"}
              </Button>
            }
            reload={() => {
              setBindingId(null)
              setOpened({ entry: live, generation: opened.generation })
              setAttempt((a) => a + 1)
            }}
          />
        )}
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="关闭工作台"
          title="关闭工作台"
          onClick={close}
        >
          <X />
        </Button>
      </header>
      {!online && catalogFailure}
      <div hidden={!online} className="min-h-0 flex-1">
        <ExtensionFrame
          key={attempt}
          entry={opened.entry}
          connectionGeneration={opened.generation}
          collapsed={!online}
          onMounted={setBindingId}
          onClose={close}
          fallback={
            <div
              role="status"
              className="grid h-full place-content-center justify-items-center gap-3"
            >
              <span>工作台页面加载失败</span>
              <Button
                variant="outline"
                onClick={() => {
                  host.refreshCatalog()
                  if (live) setOpened({ entry: live, generation: opened.generation })
                  setBindingId(null)
                  setAttempt((a) => a + 1)
                }}
              >
                重试
              </Button>
            </div>
          }
        />
      </div>
    </section>
  )
}
