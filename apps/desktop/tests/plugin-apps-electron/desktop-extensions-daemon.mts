import { getDataDir, getDesktopDataDir, initializeDataRoot } from "@vykor/host-config/paths"
import { runRegisteredDaemon } from "@vykor/server/daemon-host"
import { importLegacyNotes } from "@vykor/services/notes"
import { SessionStore } from "@vykor/services"
import { join } from "node:path"

await initializeDataRoot()
// A fresh desktop performs this first-run import before its daemon starts.
await importLegacyNotes({ databasePath: join(getDataDir(), "session-runtime/sessions.db"), destination: join(getDesktopDataDir(), "notes") })
const store = new SessionStore({ path: join(getDataDir(), "session-runtime/sessions.db") })
store.sessions.create({ id: "desktop-visual-check", title: "浮窗验收对话", model: "offline", cwd: process.cwd(), metadata: { desktop: { workspaceMode: "outside_project" } } })
for (const [id, title, count] of [["record-a", "春天的记录", 105], ["record-b", "冬天的记录", 2]] as const) {
  store.sessions.create({ id, title, model: "offline", cwd: process.cwd(), metadata: { desktop: { workspaceMode: "outside_project" } } })
  for (let index = 1; index <= count; index++) {
    const messageId = id + "-" + index
    store.conversations.createMessage({ id: messageId, sessionId: id, role: index % 2 ? "user" : "assistant" })
    store.conversations.upsertMessagePart({ id: messageId + "-text", messageId, sessionId: id, type: "text", status: "completed", text: title + "第" + index + "条" })
  }
}
store.conversations.upsertMessagePart({
  id: "record-a-tool", messageId: "record-a-2", sessionId: "record-a", type: "tool", status: "completed",
  toolName: "Read", toolUseId: "read-a", input: { file_path: "spring.txt" },
  output: { content: [{ type: "text", text: "春季工具详情" }] }, metadata: { privateMarker: "内部记录不可见" },
})
store.conversations.upsertMessagePart({
  id: "record-a-thinking", messageId: "record-a-2", sessionId: "record-a", type: "reasoning",
  status: "completed", text: "隐藏推理不可见",
})
store.close()
const controller = new AbortController()
process.on("disconnect", () => controller.abort())
process.on("message", message => { if (message === "close") controller.abort() })
await runRegisteredDaemon({ launcher: "cli", version: "1.0.0", signal: controller.signal })
