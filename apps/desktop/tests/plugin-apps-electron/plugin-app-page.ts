import { App, PostMessageTransport, type McpUiHostContext } from "@modelcontextprotocol/ext-apps"
declare global { interface Window { fixtureTool: string; fixtureApp: App; fixtureHandshakes: number; fixtureResult?: unknown; fixtureError?: string; fixtureHistory: unknown[] } }
window.fixtureHandshakes = 0
const app = new App({ name: "Resident fixture", version: "1" }, { availableDisplayModes: ["inline", "fullscreen"] }, { autoResize: false })
window.fixtureApp = app
window.fixtureHistory = []
app.ontoolresult = result => { window.fixtureHistory.push(result.structuredContent) }
let abort: AbortController | undefined
let readResult: unknown, readErrors: unknown[] = [], readPending = false
const manualRead = document.createElement("button")
manualRead.id = "read-draft"
manualRead.textContent = "Read again"
manualRead.hidden = true
document.body.append(manualRead)
const visible = () => {
  const size = app.getHostContext()?.containerDimensions as { width?: number; height?: number } | undefined
  return !document.hidden && size?.width !== 0 && size?.height !== 0
}
let readLifetime: AbortController | undefined
const onContextChanged = (_context: McpUiHostContext) => { if (!visible()) readLifetime?.abort() }
app.onhostcontextchanged = onContextChanged
document.addEventListener("visibilitychange", () => { if (!visible()) readLifetime?.abort() })
app.onteardown = async () => { readLifetime?.abort(); return {} }
async function readDraft() {
  if (readPending || !visible()) return
  readPending = true
  readErrors = []
  readLifetime = new AbortController()
  const { signal } = readLifetime
  manualRead.hidden = true
  try {
    for (let attempt = 1; attempt <= 4 && !signal.aborted && visible(); attempt++) {
      try {
        const result = await app.callServerTool({ name: window.fixtureTool === "save" ? "read" : "ReadDocument", arguments: {} }, { signal })
        readResult = result.structuredContent
        return
      } catch (error) {
        const failure = error as { code?: number; data?: { code?: string; notAccepted?: boolean } }
        readErrors.push({ code: failure.code, data: failure.data })
        if (failure.data?.code !== "plugin_app_busy" || failure.data.notAccepted !== true || attempt === 4) break
        await new Promise<void>((resolve) => setTimeout(resolve, 250))
      }
    }
    manualRead.hidden = false
  } finally { readPending = false }
}
manualRead.onclick = () => void readDraft()
Object.assign(window, { fixtureReadOnOpen: readDraft, fixtureReadState: () => ({ readResult, readErrors, readPending }) })
for (const [id, wait] of [["save", false], ["wait", true]] as const) document.getElementById(id)!.onclick = () => {
  abort = new AbortController()
  void app.callServerTool({ name: window.fixtureTool, arguments: { value: (document.getElementById("draft") as HTMLInputElement).value, ...(wait ? { wait } : {}) } }, { signal: abort.signal })
    .then(result => { window.fixtureResult = result; document.getElementById("result")!.textContent = JSON.stringify(result) }, error => { window.fixtureError = String(error) })
}
document.getElementById("cancel")!.onclick = () => abort?.abort()
void app.connect(new PostMessageTransport(window.parent, window.parent)).then(() => { window.fixtureHandshakes++ })
