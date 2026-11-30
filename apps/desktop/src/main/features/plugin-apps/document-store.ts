import {
  IsolatedDocumentStore,
  PLUGIN_APP_SCHEME,
  WindowDocumentBudget,
  type IsolatedDocumentInput,
} from "./isolated-documents"
export { PLUGIN_APP_SCHEME }

interface AppDocument extends IsolatedDocumentInput {
  sessionId: string
  appId: string
}
export class PluginAppDocumentStore extends IsolatedDocumentStore<AppDocument> {
  constructor(
    onRevoke?: (mountId: string, ownerId: number) => void,
    budget = new WindowDocumentBudget()
  ) {
    super(PLUGIN_APP_SCHEME, budget, onRevoke)
  }
  override register(input: AppDocument) {
    const session = [...this.documents.values()].filter(
      (doc) => doc.ownerId === input.ownerId && doc.sessionId === input.sessionId
    )
    if (session.some((doc) => doc.appId === input.appId))
      throw new Error("plugin_app_already_mounted")
    if (session.length >= 4) throw new Error("plugin_app_capacity_reached")
    return super.register(input)
  }
}
