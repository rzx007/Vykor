import { createRoot } from "react-dom/client"
import { useState } from "react"
import { PluginAppsProvider, usePluginApps, usePluginAppPages } from "../../src/renderer/src/components/desktop/shell/plugin-apps/provider"
import { PluginAppAnchor } from "../../src/renderer/src/components/desktop/shell/plugin-apps/panel"
import { PluginAppComposerContext } from "../../src/renderer/src/components/desktop/shell/plugin-apps/composer-context"
import { pluginAppModelContexts } from "../../src/renderer/src/components/desktop/shell/plugin-apps/plugin-app-model-context"
import { PluginAppToolResultEntries } from "../../src/renderer/src/components/desktop/shell/plugin-apps/tool-result-entry"
import { ConversationExtensionTabs } from "../../src/renderer/src/components/desktop/shell/desktop-extensions/session-entries"
import { SessionViewAnchor, SessionViewsProvider, useSessionViews } from "../../src/renderer/src/components/desktop/shell/desktop-extensions/session-views"
import { ExtensionContext } from "../../src/renderer/src/components/desktop/shell/desktop-extensions/context"
import { useDesktopSessionStore } from "../../src/renderer/src/stores/desktop-session"
import { UtilityPanel } from "../../src/renderer/src/components/desktop/layout/main-layout/utility-panel/utility-panel"
import { desktopExtensionEntries } from "../../src/shared/desktop-extension-types"
import type { DesktopSessionView } from "../../src/shared/session-types"
import type { ApprovedDesktopCatalog } from "@vykor/protocol"
import "../../src/renderer/src/assets/main.css"
declare global { interface Window { fixtureOpen(sessionId: string, pluginId: string, surfaceId?: string): Promise<string>; fixtureMount(source: {sessionId: string; appId: string}): Promise<string>; fixtureVisible(visible: boolean): void; fixtureSelect(sessionId: string): void; fixtureRelease(): Promise<void>; fixtureClose(): Promise<void>; fixtureSavedWindow?: Window | null; fixturePush(result: unknown): void } }
function Surface() {
  const manager = usePluginApps()!, pages = usePluginAppPages()
  const [visible, setVisible] = useState(true), [session, setSession] = useState("app-session")
  window.fixtureVisible = setVisible; window.fixtureSelect = setSession
  Object.assign(window, { fixtureMode: (mode: "inline" | "fullscreen") => {
    const page = manager.snapshot().find(item => item.controller.state.source.sessionId === session)
    page?.requestDisplayMode?.(mode)
  } })
  window.fixtureOpen = async (sessionId, pluginId, surfaceId = "editor") => (await manager.open(sessionId, pluginId, surfaceId, "Editor")).id
  window.fixtureMount = async source => (await manager.mount(source, "Editor")).id
  Object.assign(window, { fixtureContextIds: () => pluginAppModelContexts.forSession(session).map(item => item.id),
    fixtureOpenResult: async (sessionId: string, partId: string) => (await manager.openToolResult(sessionId, partId)).id })
  window.fixtureRelease = () => manager.dispose()
  const page = pages.find(item => item.controller.state.source.sessionId === session)
  window.fixturePush = result => page?.transport?.queueInitial({ arguments: {}, result })
  window.fixtureClose = async () => { if (page) { await page.controller.refresh(); await manager.remove(page.id, true) } }
  return <div style={{ position: "fixed", inset: 0 }}><PluginAppComposerContext sessionId={session} readOnly={false} />{page && <PluginAppAnchor pageId={page.id} visible={visible} />}</div>
}

function Workspace({ view }: { view: DesktopSessionView }) {
  const session = useSessionViews()
  const pages = usePluginAppPages()
  Object.assign(window, { fixtureAppIdentity: () => pages.map(({ id, controller }) => ({ mountId: id, appId: controller.state.source.appId })) })
  return <div className="fixed inset-0 flex">
    <main className="flex w-1/2 flex-col">
      <ConversationExtensionTabs />
      {session?.selected && <div className="min-h-0 flex-1"><SessionViewAnchor id={session.selected} /></div>}
      <div hidden={!!session?.selected}><PluginAppToolResultEntries parts={view.parts} /></div>
    </main>
    <aside className="w-1/2">
      <UtilityPanel scopeId={`session:${view.session.id}`} open maximized={false} onToggleMaximized={() => {}} onClose={() => {}}
        fileOpenRequest={null} reviewOpenRequest={null} terminalOpenRequest={null} toolOpenRequest={null}
        onOpenFile={() => {}} onOpenReview={() => {}} onOpenTerminal={() => {}} />
    </aside>
  </div>
}

function Host() {
  const [workspace, setWorkspace] = useState<{ view: DesktopSessionView; catalog: ApprovedDesktopCatalog }>()
  Object.assign(window, { fixtureShowEntries: (view: DesktopSessionView, catalog: ApprovedDesktopCatalog) => {
    useDesktopSessionStore.setState({ activeSessionId: view.session.id, sessionView: view, sessionReadAccess: {
      sessionID: view.session.id, signal: new AbortController().signal, connection: {} as NonNullable<ReturnType<typeof useDesktopSessionStore.getState>["sessionReadAccess"]>["connection"],
    } })
    setWorkspace({ view, catalog })
  } })
  if (!workspace) return <Surface />
  const { view, catalog } = workspace
  return <ExtensionContext.Provider value={{ snapshot: {
    ...desktopExtensionEntries(catalog, "fixture"), sourceKey: "fixture", revision: catalog.revision, connectionGeneration: 1,
    online: true, reloadRequiredBindings: [], localAssets: [], prefs: { startVisual: "builtin", brand: null, floating: {} },
  }, catalogError: false, windowVisible: true, context: { theme: "light", page: "conversation", reducedMotion: false },
  refreshCatalog: () => {}, save: async () => {}, importVisual: async () => {}, open: async () => {}, close: async () => {} }}>
    <SessionViewsProvider pathname={`/conversation/${view.session.id}`}><Workspace view={view} /></SessionViewsProvider>
  </ExtensionContext.Provider>
}

createRoot(document.getElementById("root")!).render(<PluginAppsProvider><Host /></PluginAppsProvider>)
