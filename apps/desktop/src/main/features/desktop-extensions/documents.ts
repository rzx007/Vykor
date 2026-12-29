import { installPluginBridge } from "./plugin-bridge"
import {
  DESKTOP_EXTENSION_SCHEME,
  IsolatedDocumentStore,
  type WindowDocumentBudget,
} from "../plugin-apps/isolated-documents"

const errorRelay =
  "<script>(()=>{const report=()=>parent.postMessage({type:'vykor.desktop.error',version:1},'*');addEventListener('error',report);addEventListener('unhandledrejection',report)})()</script>"

export class DesktopExtensionDocumentStore extends IsolatedDocumentStore {
  constructor(budget: WindowDocumentBudget, onRevoke?: (bindingId: string, owner: number) => void) {
    super(DESKTOP_EXTENSION_SCHEME, budget, onRevoke)
  }
  protected override renderHtml(html: string): string {
    // Keep standards mode while installing the failure signal before the first author script.
    return html.replace(/^(\s*<!doctype\s+html\s*>)?/i, (doctype) => doctype + errorRelay + `<script>(${installPluginBridge.toString()})()</script>`)
  }
}
