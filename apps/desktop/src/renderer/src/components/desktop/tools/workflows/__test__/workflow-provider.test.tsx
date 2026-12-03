// @vitest-environment jsdom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"
import type { DesktopWorkflowSnapshot } from "@shared/workflow-types"
import * as workflowReads from "@shared/read-workflows"
import { sidebarQuery } from "@renderer/stores/desktop-session/sidebar-query"
import { useDesktopSessionStore } from "@renderer/stores/desktop-session"
import { WorkflowProvider, useWorkflows } from "../workflow-provider"

function connect() {
  const connection = sidebarQuery.connect({ baseUrl: "http://127.0.0.1:4310", token: "vks1_" + "a".repeat(64) })
  connection.writeAccess = async () => ({ libraryID: "workflow-tests", operations: ["workflow.cancel"] })
  return connection
}

it("does not let completion of a previous session cancellation invalidate the new session read", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  let releaseCancel!: () => void
  let resolveNew!: (snapshot: DesktopWorkflowSnapshot) => void
  const read = ({ sessionId }: { sessionId: string }): Promise<DesktopWorkflowSnapshot> =>
    sessionId === "old"
      ? Promise.resolve({
          sessionId,
          runs: [
            {
              id: "a",
              jobId: "a",
              target: { kind: "workflow", jobId: "a" },
              sessionId,
              title: "Old session workflow",
              status: "running",
              summary: "",
              startedAt: 1,
              updatedAt: 1,
              canCancel: true,
              tasks: [],
              detailsAvailable: false,
              needsReconciliation: false,
              reconciliationIssues: [],
              events: [],
              eventsTruncated: false,
            },
          ],
          errors: [],
          hasMore: false,
        })
      : new Promise<DesktopWorkflowSnapshot>((resolve) => {
          resolveNew = resolve
        })
  const connection = connect()
  const readWorkflows = vi.spyOn(workflowReads, "readDesktopWorkflows").mockImplementation((_jobs, sessionId) => read({ sessionId }))
  connection.cancelWorkflow = async () => new Promise(resolve => {
    releaseCancel = () => resolve({ snapshot: {} as never })
  })
  const container = document.createElement("div")
  const root = createRoot(container)
  function Probe() {
    const state = useWorkflows()
    return (
      <>
        <p>{state?.snapshot?.sessionId ?? "loading"}</p>
        <button
          onClick={() => {
            void state?.cancel("a")
          }}
        >
          stop
        </button>
      </>
    )
  }
  const render = (sessionId: string) => {
    useDesktopSessionStore.setState({ sessionReadAccess: { sessionID: sessionId, connection, signal: connection.signal } })
    root.render(<WorkflowProvider sessionId={sessionId} revision={0} syncStatus="connected" onOpen={() => {}}>
      <Probe />
    </WorkflowProvider>)
  }
  try {
    await act(async () => render("old"))
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 130))
    })
    await act(async () => container.querySelector("button")!.click())
    await act(async () => render("new"))
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 130))
    })
    await act(async () => releaseCancel())
    await act(async () => resolveNew({ sessionId: "new", runs: [], errors: [], hasMore: false }))
    expect(container.querySelector("p")?.textContent).toBe("new")
  } finally {
    await act(async () => root.unmount())
    readWorkflows.mockRestore()
    sidebarQuery.disconnect("test")
    vi.unstubAllGlobals()
  }
})

it("ignores an old session response arriving after the user has switched sessions", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  let resolveOld!: (snapshot: DesktopWorkflowSnapshot) => void
  const read = vi.fn(({ sessionId }: { sessionId: string }) =>
    sessionId === "old"
      ? new Promise<DesktopWorkflowSnapshot>((resolve) => {
          resolveOld = resolve
        })
      : Promise.resolve({ sessionId, runs: [], errors: [], hasMore: false })
  )
  const connection = connect()
  const readWorkflows = vi.spyOn(workflowReads, "readDesktopWorkflows").mockImplementation((_jobs, sessionId) => read({ sessionId }))
  const container = document.createElement("div")
  const root = createRoot(container)
  function Probe() {
    const state = useWorkflows()
    return <p>{state?.snapshot?.sessionId ?? "loading"}</p>
  }
  const render = (sessionId: string) => {
    useDesktopSessionStore.setState({ sessionReadAccess: { sessionID: sessionId, connection, signal: connection.signal } })
    root.render(<WorkflowProvider sessionId={sessionId} revision={0} syncStatus="connected" onOpen={() => {}}>
      <Probe />
    </WorkflowProvider>)
  }
  await act(async () => {
    render("old")
  })
  await act(async () => {
    await new Promise((r) => setTimeout(r, 130))
  })
  await act(async () => {
    render("new")
  })
  await act(async () => {
    await new Promise((r) => setTimeout(r, 130))
  })
  expect(container.textContent).toBe("new")
  await act(async () => {
    resolveOld({ sessionId: "old", runs: [], errors: [], hasMore: false })
  })
  expect(container.textContent).toBe("new")
  await act(async () => root.unmount())
  readWorkflows.mockRestore()
  sidebarQuery.disconnect("test")
  vi.unstubAllGlobals()
})
