import { describe, expect, it, vi } from "vitest"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { ComponentType } from "react"
import { QueryEngine, ToolRegistry } from "@vykor/core"
import { CURRENT_PROTOCOL_VERSION, PROTOCOL_VERSION_HEADER } from "@vykor/protocol"
import { VykorHttpServer } from "../../../packages/server/src/http/server"
import { SidebarQuery } from "../../../apps/desktop/src/renderer/src/stores/desktop-session/sidebar-query"
import { observeSession } from "../../../apps/desktop/src/renderer/src/stores/desktop-session/session-observation"
import { desktopSessionRecord, desktopSessionView } from "../../../apps/desktop/src/shared/session-view"
import { isToolGenerationPresentation, withToolGenerationPresentation } from "../../../apps/desktop/src/renderer/src/components/desktop/conversation-page/message/activity/tool-generation-presentation"
import type { DesktopSessionView } from "../../../apps/desktop/src/shared/session-types"
import { OpenAICompatibleClient } from "../../../packages/api/src/providers/openai"
import { FrameworkAgentRun } from "../../../packages/agent-runtime/src/kernel/framework-agent-run"
import { AgentEventBus } from "../../../packages/agent-runtime/src/kernel/event-source"
import { fileWriteTool } from "../../../packages/tools/src/file/write"
import { DaemonAgentEventProjector } from "../../../packages/server/src/application/agent/daemon-agent-event-projector"
import { SessionTranscriptProjection } from "../../../packages/server/src/application/session/transcript/transcript-projection"
import { SessionEventPublisher } from "../../../packages/server/src/application/session/transcript/session-event-publisher"

// 在用例开始前加载聊天组件，避免首次加载占用断言的超时限额。
const { ConversationTranscript } = await vi.importActual<{ ConversationTranscript: ComponentType<any> }>(
  "../../../apps/desktop/src/renderer/src/components/desktop/conversation-page/transcript/transcript")
const { MessageScroller, MessageScrollerProvider } = await vi.importActual<{
  MessageScroller: ComponentType<any>; MessageScrollerProvider: ComponentType<any>
}>("../../../apps/desktop/src/renderer/src/components/ui/message-scroller")

describe("Write generation through runtime, projection and desktop", () => {
  it("shows a real Write generation in the transcript while arguments are paused, then hands off once", async () => {
    const directory = mkdtempSync(join(tmpdir(), "vykor-write-timing-"))
    const server = new VykorHttpServer({ storePath: join(directory, "session.db"), token: "instance", logger() {} })
    const lifetime = new AbortController()
    let observation: Promise<void> | undefined
    let run: FrameworkAgentRun | undefined
    let releaseArguments: (() => void) | undefined
    try {
      const target = join(directory, "new.html")
      const body = "<p>generated content</p>\n".repeat(160)
      const raw = JSON.stringify({ file_path: target, content: body })
      const split = Math.floor(raw.length / 2)
      const argumentsGate = new Promise<void>(resolve => { releaseArguments = resolve })
      let notifyPaused!: () => void
      const providerPaused = new Promise<void>(resolve => { notifyPaused = resolve })
      const { url } = await server.listen()
      const store = server.store
      const project = await server.application.projects.inspect(directory)
      const session = server.application.commands.createSession({ cwd: directory, projectId: project.id, model: "test" })
      const grant = await server.app.request("/session-access", { method: "POST", headers: {
        authorization: "Bearer instance", [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION),
      }, body: JSON.stringify({ projectIds: [project.id] }) })
      expect(grant.status).toBe(201)
      const { token } = await grant.json() as { token: string }
      const connection = new SidebarQuery().connect({ baseUrl: url, token })
      let latest: DesktopSessionView | undefined
      let observationError: unknown
      observation = observeSession(connection, session.id, view => {
        latest = desktopSessionView(view, desktopSessionRecord(view.session))
      }, error => { observationError = error }, lifetime.signal)
      const waitForView = (matches: (view: DesktopSessionView) => boolean) => vi.waitFor(() => {
        if (observationError) throw observationError
        if (!latest || !matches(latest)) throw new Error("Waiting for the renderer's session update")
        return latest
      }, { timeout: 5_000 })
      await waitForView(view => view.session.id === session.id)
      const publisher = new SessionEventPublisher(store.conversations, server.application.events)
      const projector = new DaemonAgentEventProjector({
        projectorId: "daemon-agent:agent", rootSessionId: session.id,
        rootAgent: {} as never, store, transcriptProjection: new SessionTranscriptProjection(store),
        executionProjector: {} as never, liveChildren: { register() {}, unregister() {} },
        events: publisher, log() {},
      })
      const client = new OpenAICompatibleClient({ apiKey: "test" })
      let requests = 0
      client.client = { chat: { completions: { create: async (_request: unknown, options: { signal?: AbortSignal }) => ({
        async *[Symbol.asyncIterator]() {
          if (requests++ === 0) {
            yield { choices: [{ delta: { tool_calls: [{ index: 0, id: "write-call", type: "function",
              function: { name: "Write", arguments: raw.slice(0, split) } }] } }] }
            notifyPaused()
            await argumentsGate
            options.signal?.throwIfAborted()
            yield { choices: [{ delta: { tool_calls: [{ index: 0,
              function: { arguments: raw.slice(split) } }] } }] }
            yield { choices: [{ delta: {}, finish_reason: "tool_calls" }] }
          } else {
            yield { choices: [{ delta: { content: "Finished" } }] }
            yield { choices: [{ delta: {}, finish_reason: "stop" }] }
          }
        },
      }) } } } as never
      let executions = 0
      const registry = new ToolRegistry()
      registry.register({ ...fileWriteTool, execute: async (input, context) => {
        executions++
        return fileWriteTool.execute(input, context)
      } }, { kind: "builtin" })
      const engine = new QueryEngine(client, registry,
        { checkTool: async () => ({ action: "allow" as const }) },
        { execute: async () => ({ blocked: false }) },
        { cwd: directory, sessionId: session.id, model: "test", trajectoryTrackerFactory: false })
      const actualEvents: string[] = []
      run = new FrameworkAgentRun({
        agentId: "agent", ids: { inputId: "input", runId: "run", traceId: "trace" },
        content: "Create the file", delivery: "queue", sessionId: session.id,
        getHistory: () => engine.getHistory(),
        engine, preparation: { prepare: async () => ({ run: { tools: new Map(registry.getAll().map(tool => [tool.name, { definition: tool, invoke: tool.execute.bind(tool) }])) }, release() {} }) },
        eventBus: new AgentEventBus(async event => { actualEvents.push(event.type); await projector.apply(event) }),
        effects: {} as never, children: { cwd: directory, createController: () => ({}) } as never,
        onSettled() {},
      })
      await Promise.race([providerPaused, run.result.then(result => { throw new Error(`Model did not reach the arguments gate: ${JSON.stringify(result)}`) })])
      const pausedView = await waitForView(view => view.runs.some(run => Array.isArray(run.metadata.toolGeneration) &&
        run.metadata.toolGeneration.some(entry => entry.toolName === "Write")))
      const presented = withToolGenerationPresentation(pausedView.runs, pausedView.messages, pausedView.parts)
      const generated = presented.parts.filter(isToolGenerationPresentation)
      expect(pausedView.runs[0]?.metadata.toolGeneration).toEqual([expect.objectContaining({ toolName: "Write" })])
      expect(generated).toHaveLength(1)
      expect(generated[0]).toMatchObject({ toolName: "Write", metadata: {
        toolProgress: { phase: "generating", executionState: "not_started" },
      } })
      expect(generated[0]?.toolUseId).toBeUndefined()
      expect(pausedView.parts.filter(part => part.type === "tool")).toHaveLength(0)
      expect(executions).toBe(0)
      expect(existsSync(target)).toBe(false)
      const html = renderToStaticMarkup(createElement(MessageScrollerProvider, null,
        createElement(MessageScroller, null, createElement(ConversationTranscript, {
          messages: pausedView.messages, parts: pausedView.parts, runs: pausedView.runs,
          running: true, canEditLastUserMessage: false, canOpenReview: false,
          onEditLastUserMessage() {}, onCopyAssistantMessage() {}, onOpenFile() {}, onOpenReview() {}, onOpenTerminal() {},
        }))))
      const groupHtml = html.match(/<section aria-label="工具活动组"[^>]*>([\s\S]*?)<\/section>/)?.[1]
      expect(groupHtml).toBeDefined()
      expect(groupHtml).toContain("写入文件")
      expect(groupHtml).toContain("new.html")
      expect(groupHtml).toContain('aria-label="正在生成文件内容，尚未开始执行"')
      expect(html).not.toContain("文件编辑 1 次")

      releaseArguments?.()
      await run.result
      const completedView = await waitForView(view => view.runs.some(item => item.id === "run" && item.status === "completed"))
      expect(withToolGenerationPresentation(completedView.runs, completedView.messages, completedView.parts)
        .parts.filter(isToolGenerationPresentation)).toHaveLength(0)
      const formal = completedView.parts.filter(part => part.type === "tool")
      expect(formal).toHaveLength(1)
      expect(formal[0]).toMatchObject({ toolName: "Write", toolUseId: "write-call", status: "completed",
        output: { executionState: "completed" }, isError: false })
      expect(executions).toBe(1)
      expect(actualEvents.filter(type => type === "tool.started")).toHaveLength(1)
      expect(actualEvents.filter(type => type === "tool.completed")).toHaveLength(1)
      expect(engine.getHistory().filter(message => message.type === "tool_result")).toHaveLength(1)
      expect(readFileSync(target, "utf8")).toBe(body)
    } finally {
      lifetime.abort()
      releaseArguments?.()
      if (run) await run.interrupt()
      try { await Promise.all([server.close(), observation]) }
      finally { rmSync(directory, { recursive: true, force: true }) }
    }
  })
})
