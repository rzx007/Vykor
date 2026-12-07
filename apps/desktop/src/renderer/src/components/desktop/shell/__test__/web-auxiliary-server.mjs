import { VykorHttpServer } from "../../../../../../../../../packages/server/src/http/server.ts"
import { createInterface } from "node:readline"
import { createServer } from "node:http"
import { once } from "node:events"
import { writeFile } from "node:fs/promises"

const directory = process.argv[2]
process.env.VYKOR_CONFIG_DIR = directory
const modelServer = createServer(async (request, response) => {
  for await (const _chunk of request) { /* Consume the external model request. */ }
  const frame = (delta, finish_reason = null) => "data: " + JSON.stringify({ id: "fixture", object: "chat.completion.chunk",
    model: "test", choices: [{ index: 0, delta, finish_reason }] }) + "\n\n"
  response.writeHead(200, { "content-type": "text/event-stream" })
  response.end(frame({ role: "assistant", content: "Fixture model reply" }) + frame({}, "stop") + "data: [DONE]\n\n")
}).listen(0, "127.0.0.1")
await once(modelServer, "listening")
const settings = { provider: "fixture", model: "test", apiFormat: "openai",
  customProviders: [{ id: "fixture", displayName: "Fixture model", apiFormat: "openai", baseUrl: `http://127.0.0.1:${modelServer.address().port}/v1`,
    models: [{ id: "test", displayName: "Fixture model" }] }], permission: { mode: "ask" }, plugins: { enabled: false },
  memory: { enabled: false, sessionMemoryEnabled: false, autoExtractEnabled: false, autoDreamEnabled: false } }
await writeFile(directory + "/settings.json", JSON.stringify(settings))
await writeFile(directory + "/credentials.json", JSON.stringify({ fixture: { api_key: "fixture-key" } }))
const server = new VykorHttpServer({ storePath: directory + "/sessions.db", token: "instance", logger() {},
  settings, getSettingsForCwd: async () => settings })
await server.application.ready()
const project = await server.application.projects.inspect(directory)
for (const [id, title] of [["parent", "Parent conversation"], ["other", "Other conversation"]])
  server.store.sessions.create({ id, title, cwd: directory, projectId: project.id, model: "test", metadata: { runtime: { model: "test", provider: "fixture" } } })
server.store.sessions.create({ id: "legacy-plan", title: "Legacy plan", cwd: directory, projectId: project.id, model: "test",
  metadata: { runtime: { model: "test", provider: "fixture", approvalMode: "auto_review", workMode: "plan" } } })
server.store.sessions.create({ id: "scheduled-plan", title: "Scheduled read-only", cwd: directory, projectId: project.id, model: "test",
  metadata: { runtime: { model: "test", approvalMode: "ask", workMode: "plan" },
    scheduledTask: { taskId: "fixture-schedule", scheduledRunId: "fixture-schedule-run", destination: "standalone", executionMode: "local" } } })
const child = server.store.sessions.create({ id: "agent-child", parentId: "parent", cwd: directory, projectId: project.id,
  model: "test", title: "Agent child view", metadata: { childId: "agent-task" } })
server.store.runs.createSessionTask({ id: "agent-task", sessionId: "parent", childSessionId: child.id,
  type: "agent", description: "Review child", cwd: directory })
const goal = server.store.goals.createGoal({ id: "fixture-goal", sessionId: "parent", objective: "Initial goal", maxAutoTurns: 2 })
server.store.goals.updateGoal(goal.id, { expectedRevision: goal.revision, status: "paused" })
const { url } = await server.listen()
process.stdout.write(JSON.stringify({ url, projectId: project.id }) + "\n")
let previousDiagnostics
const diagnostics = process.env.VYKOR_AUXILIARY_GATE_DIAGNOSTICS === "1" ? setInterval(() => {
  const snapshot = JSON.stringify({
    shared: [...server.application.operationGate.shared.values()].map(({ sessionId }) => sessionId),
    agents: [...server.application.agentPool.agents].map(([id, entry]) => ({ id, state: entry.state, loaded: !!entry.agent, generation: entry.generation })),
  })
  if (snapshot !== previousDiagnostics) { previousDiagnostics = snapshot; process.stderr.write("Auxiliary gate: " + snapshot + "\n") }
}, 100).unref() : undefined
const input = createInterface({ input: process.stdin })
input.on("line", async () => {
  input.close()
  if (diagnostics) clearInterval(diagnostics)
  await server.close()
  modelServer.closeAllConnections()
  modelServer.close()
  process.exit(0)
})
