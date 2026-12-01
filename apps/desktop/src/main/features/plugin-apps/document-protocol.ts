import { protocol, webContents, type Session } from "electron"
import { DesktopExtensionEvents } from "../../../shared/desktop-extension-types"
import { PluginAppDocumentStore, PLUGIN_APP_SCHEME } from "./document-store"
import { DesktopExtensionDocumentStore } from "../desktop-extensions/documents"
import { DESKTOP_EXTENSION_SCHEME, WindowDocumentBudget } from "./isolated-documents"
import { registerIsolatedDocumentPolicy } from "./document-security"
import { COMPONENT_SCHEME, type ComponentModuleStore } from "../desktop-extensions/component-modules"

const budget = new WindowDocumentBudget()
export const desktopPluginAppDocuments = new PluginAppDocumentStore((mountId, ownerId) => {
  const owner = webContents.fromId(ownerId)
  if (owner && !owner.isDestroyed()) owner.send("plugin-apps:revoked", { mountId })
}, budget)
export const desktopExtensionDocuments = new DesktopExtensionDocumentStore(
  budget,
  (bindingId, ownerId) => {
    const owner = webContents.fromId(ownerId)
    if (owner && !owner.isDestroyed()) owner.send(DesktopExtensionEvents.revoked, { bindingId })
  }
)

export function registerPluginAppScheme(): void {
  protocol.registerSchemesAsPrivileged([
    ...[PLUGIN_APP_SCHEME, DESKTOP_EXTENSION_SCHEME].map((scheme) => ({
      scheme,
      privileges: { standard: true, secure: true },
    })),
    { scheme: COMPONENT_SCHEME, privileges: { standard: true, secure: true, corsEnabled: true, supportFetchAPI: true } },
  ])
}
export function installComponentProtocol(session: Session, modules: ComponentModuleStore): void {
  session.protocol.handle(COMPONENT_SCHEME, (request) => modules.respond(request))
  registerIsolatedDocumentPolicy(session, COMPONENT_SCHEME, modules)
}
export function installPluginAppDocumentProtocol(
  store: PluginAppDocumentStore,
  session: Session
): void {
  for (const documents of [store, desktopExtensionDocuments]) {
    session.protocol.handle(documents.scheme, (request) => documents.respond(request))
    registerIsolatedDocumentPolicy(session, documents.scheme, documents)
  }
}
