// @vitest-environment jsdom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createActivityState } from "@renderer/stores/desktop-session/activity-state"
import { useDesktopSessionStore } from "@renderer/stores/desktop-session"
import type { DesktopScheduledActivity } from "@shared/activity-types"
import { ScheduledPage } from "../scheduled-page"

const grant = vi.hoisted(() => ({ connection: undefined as unknown }))
vi.mock("@renderer/stores/desktop-session/sidebar-query", async importOriginal => ({
  ...await importOriginal<typeof import("@renderer/stores/desktop-session/sidebar-query")>(),
  useSidebarConnection: () => grant.connection,
}))
let scheduleApi: Record<string, ReturnType<typeof vi.fn>>
let controller: AbortController | undefined
let librarySequence = 0
let originalLibrary: string
function connectSchedule(libraryId: string, schedule = scheduleApi) {
  controller?.abort()
  controller = new AbortController()
  grant.connection = { library: async () => libraryId, signal: controller.signal, platform: { schedule } }
}

vi.mock("@renderer/components/appearance/appearance-provider", () => ({
  useAppearance: () => ({ resolvedReducedMotion: true }),
}))
vi.mock("motion/react", () => ({
  AnimatePresence: ({ children }: { children: React.ReactNode }) => children,
  motion: {
    section: ({ children }: { children: React.ReactNode }) => <section>{children}</section>,
  },
}))
vi.mock("@renderer/components/ui/scroll-area", () => ({
  ScrollArea: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))
vi.mock("../scheduled-header", () => ({ ScheduledHeader: () => <div>Scheduled</div> }))
vi.mock("../task-row", () => ({
  TaskRow: ({
    task,
    running,
    onSelect,
    onRunNow,
    onDelete,
  }: {
    task: { id: string; runCount?: number }
    running: boolean
    onSelect: () => void
    onRunNow: () => void
    onDelete: () => void
  }) => (
    <>
      <button data-running={running} data-run-count={task.runCount ?? 0} onClick={onSelect}>
        {task.id}
      </button>
      <button data-run-now={task.id} onClick={onRunNow}>
        Run {task.id}
      </button>
      <button data-delete={task.id} onClick={onDelete}>
        Delete {task.id}
      </button>
    </>
  ),
}))
vi.mock("../scheduled-detail", () => ({
  DetailPanel: ({
    task,
    runs,
    onDelete,
  }: {
    task: { id: string }
    runs: Array<{ id: string; status: string }>
    onDelete: () => void
  }) => (
    <div>
      {runs.map((run) => `${run.id}:${run.status}`).join(",")}
      <button data-delete-detail={task.id} onClick={onDelete}>
        Delete detail {task.id}
      </button>
    </div>
  ),
}))
vi.mock("../scheduled-task-editor", () => ({ ScheduledTaskEditor: () => null }))

describe("Scheduled detail read semantics", () => {
  let root: Root
  let container: HTMLDivElement
  let tasks = ["a", "b"].map((id) => ({
    id,
    name: id,
    prompt: id,
    projectPaths: [],
    status: "active",
    runCount: 0,
  }))
  let runs = ["a", "b"].map((taskId) => ({
    id: `run-${taskId}`,
    taskId,
    status: "succeeded",
    unread: true,
    sessionId: undefined,
  }))

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement("div")
    document.body.append(container)
    root = createRoot(container)
    tasks = ["a", "b"].map((id) => ({
      id,
      name: id,
      prompt: id,
      projectPaths: [],
      status: "active",
      runCount: 0,
    }))
    runs = ["a", "b"].map((taskId) => ({
      id: `run-${taskId}`,
      taskId,
      status: "succeeded",
      unread: true,
      sessionId: undefined,
    }))
    useDesktopSessionStore.setState({
      activity: createActivityState(),
      daemonStatus: { phase: "idle", message: "test", updatedAt: 0 },
      selectedScheduledTaskId: null,
    })
    originalLibrary = "fixture-library-" + ++librarySequence
    scheduleApi = {
      getStatus: vi.fn(async () => ({ unread: runs.filter((run) => run.unread).length })),
      list: vi.fn(async () => tasks.map((task) => ({ ...task }))),
      trigger: vi.fn(async () => ({ status: "accepted", runId: "fixture-run" })),
      prepareRun: vi.fn(async ({ taskId }) => ({ taskId, recovery: "original-request" })),
      reconcileRun: vi.fn(async () => { throw new Error("offline") }),
      listRuns: vi.fn(async (options: { taskId?: string; unread?: boolean; limit?: number }) =>
        runs
          .filter(
            (run) =>
              (!options?.taskId || run.taskId === options.taskId) &&
              (options?.unread === undefined || run.unread === options.unread)
          )
          .slice(0, options?.limit ?? 50)
      ),
      setRunUnread: vi.fn(async ({ runId, unread }: { runId: string; unread: boolean }) => {
        runs.find((run) => run.id === runId)!.unread = unread
      }),
    }
    connectSchedule(originalLibrary)
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    controller?.abort()
    vi.clearAllMocks()
  })

  it("can retry a transient library lookup on the same connection before loading the tasks", async () => {
    const library = vi.fn(async () => originalLibrary).mockRejectedValueOnce(new Error("暂时无法读取会话库"))
    Object.assign(grant.connection as object, { library })
    await act(async () => root.render(<ScheduledPage onStartConversation={vi.fn()} onOpenConversation={vi.fn()} />))
    expect(container.textContent).toContain("暂时无法读取会话库")
    expect(scheduleApi.list).not.toHaveBeenCalled()
    const retry = Array.from(container.querySelectorAll("button")).find(button => button.textContent === "重试连接")
    expect(retry).toBeDefined()
    await act(async () => retry!.click())
    expect(library).toHaveBeenCalledTimes(2)
    await act(async () => vi.waitFor(() => expect(scheduleApi.list).toHaveBeenCalled()))
    expect(container.querySelector('[data-run-now="a"]')).not.toBeNull()
    expect(scheduleApi.trigger).not.toHaveBeenCalled()
  })

  it("opening the list does not clear runs; opening task a clears only a", async () => {
    await act(async () => {
      root.render(
        <ScheduledPage
          onStartConversation={vi.fn()}
          onOpenConversation={vi.fn()}

        />
      )
    })
    await act(async () => {
      await new Promise<void>((resolve) => window.setTimeout(resolve, 0))
    })
    await vi.waitFor(() => expect(container.querySelector("button")?.textContent).toBe("a"))
    expect(runs.map((run) => run.unread)).toEqual([true, true])
    await act(async () => {
      container.querySelector<HTMLButtonElement>("button")!.click()
    })
    await act(async () => {
      await new Promise<void>((resolve) => window.setTimeout(resolve, 0))
    })
    await vi.waitFor(() => expect(runs.map((run) => run.unread)).toEqual([false, true]))
    expect(useDesktopSessionStore.getState().selectedScheduledTaskId).toBe("a")
  })

  it("clears task a's unread results beyond the 30 visible details", async () => {
    runs = [
      ...Array.from({ length: 32 }, (_, index) => ({
        id: `a-${index}`,
        taskId: "a",
        status: "succeeded",
        unread: true,
        sessionId: undefined,
      })),
      { id: "b-0", taskId: "b", status: "succeeded", unread: true, sessionId: undefined },
    ]
    await act(async () => {
      root.render(
        <ScheduledPage
          onStartConversation={vi.fn()}
          onOpenConversation={vi.fn()}

        />
      )
    })
    await act(async () => {
      await new Promise<void>((resolve) => window.setTimeout(resolve, 0))
    })
    await act(async () => {
      container.querySelector<HTMLButtonElement>("button")!.click()
    })
    await act(async () => {
      await new Promise<void>((resolve) => window.setTimeout(resolve, 0))
    })
    await vi.waitFor(() =>
      expect(runs.filter((run) => run.taskId === "a" && run.unread)).toHaveLength(0)
    )
    expect(runs.find((run) => run.id === "b-0")?.unread).toBe(true)
  })

  it("reconciles a lost response for the original task and retries it only after a fresh check", async () => {
    const { trigger, reconcileRun, listRuns, setRunUnread } = scheduleApi
    const target = { taskId: "a", recovery: "original-request" }
    trigger.mockRejectedValueOnce(new Error("response lost"))
    await act(async () => { root.render(<ScheduledPage onStartConversation={vi.fn()} onOpenConversation={vi.fn()} />) })
    await act(async () => { await new Promise(resolve => window.setTimeout(resolve, 0)) })
    await act(async () => {
      Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(button => button.textContent === "b")!.click()
    })
    await act(async () => { await new Promise(resolve => window.setTimeout(resolve, 0)) })
    listRuns.mockClear()
    setRunUnread.mockClear()
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-run-now="a"]')!.click() })

    expect(trigger).toHaveBeenCalledExactlyOnceWith(target, { signal: controller!.signal })
    expect(listRuns).not.toHaveBeenCalled()
    expect(setRunUnread).not.toHaveBeenCalled()
    expect(container.textContent).toContain("run-b:succeeded")
    expect(container.textContent).toContain("暂未确认定时任务操作结果")

    const click = async (label: string) => act(async () => {
      Array.from(container.querySelectorAll("button")).find(button => button.textContent === label)!.click()
    })
    reconcileRun.mockResolvedValueOnce({ status: "not_received" })
    await click("核对运行")
    expect(reconcileRun).toHaveBeenLastCalledWith(target, { signal: controller!.signal })
    expect(trigger).toHaveBeenCalledTimes(1)
    reconcileRun.mockResolvedValueOnce({ status: "not_received" })
    await click("重试原请求")
    expect(trigger).toHaveBeenCalledTimes(2)
    expect(trigger).toHaveBeenLastCalledWith(target, { signal: controller!.signal })
    expect(container.textContent).toContain("run-b:succeeded")
    expect(container.textContent).not.toContain("重试原请求")
  })

  it("keeps a pending request across route changes and same-library reconnect but isolates another library", async () => {
    const { trigger, reconcileRun } = scheduleApi
    const target = { taskId: "a", recovery: "original-request" }
    const page = () => <ScheduledPage onStartConversation={vi.fn()} onOpenConversation={vi.fn()} />
    const render = async () => {
      await act(async () => { root.render(page()) })
      await act(async () => { await new Promise(resolve => window.setTimeout(resolve, 0)) })
    }

    trigger.mockRejectedValueOnce(new Error("response lost"))
    await render()
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-run-now="a"]')!.click() })
    expect(container.textContent).toContain("暂未确认定时任务操作结果")
    await act(async () => { root.render(<div>Another route</div>) })

    connectSchedule(originalLibrary + "-replacement")
    reconcileRun.mockClear()
    await render()
    expect(container.textContent).not.toContain("暂未确认定时任务操作结果")
    expect(reconcileRun).not.toHaveBeenCalled()

    connectSchedule(originalLibrary)
    reconcileRun.mockResolvedValueOnce({ status: "accepted", runId: "original-run" })
    act(() => useDesktopSessionStore.setState({ daemonStatus: { phase: "ready", message: "restored", updatedAt: 1 } }))
    await render()
    expect(reconcileRun).toHaveBeenCalledExactlyOnceWith(target, { signal: controller!.signal })
    expect(trigger).toHaveBeenCalledTimes(1)
    expect(container.textContent).not.toContain("暂未确认定时任务操作结果")
  })

  it("shows a long-running task even when later runs push it out of the latest 50", async () => {
    runs = [
      ...Array.from({ length: 50 }, (_, index) => ({
        id: `b-${index}`,
        taskId: "b",
        status: "succeeded",
        unread: false,
        sessionId: undefined,
      })),
      { id: "a-running", taskId: "a", status: "running", unread: false, sessionId: undefined },
    ]
    const runningRun: DesktopScheduledActivity = {
      taskId: "a",
      activitySeq: 1,
      updatedAt: 1,
      executionState: "running",
      attentionState: "read",
      run: {
        id: "a-running",
        taskId: "a",
        cause: "scheduled",
        status: "running",
        scheduledFor: 1,
        unread: false,
        createdAt: 1,
        updatedAt: 1,
      },
    }
    useDesktopSessionStore.setState({
      activity: { ...createActivityState(), scheduledRuns: { "a-running": runningRun } },
    })
    await act(async () => {
      root.render(
        <ScheduledPage
          onStartConversation={vi.fn()}
          onOpenConversation={vi.fn()}

        />
      )
    })
    await act(async () => {
      await new Promise<void>((resolve) => window.setTimeout(resolve, 0))
    })
    await vi.waitFor(() => expect(container.querySelector("button")?.textContent).toBe("a"))
    expect(container.querySelector('button[data-running="true"]')?.textContent).toBe("a")
  })

  it("does not reload the full task list for read-only run events", async () => {
    const initialRun: DesktopScheduledActivity = {
      taskId: "a",
      activitySeq: 1,
      updatedAt: 1,
      executionState: "completed",
      attentionState: "unread",
      run: {
        id: "run-a",
        taskId: "a",
        cause: "scheduled",
        status: "succeeded",
        scheduledFor: 1,
        unread: true,
        createdAt: 1,
        updatedAt: 1,
      },
    }
    useDesktopSessionStore.setState({
      activity: { ...createActivityState(), scheduledRuns: { "run-a": initialRun } },
    })
    await act(async () => {
      root.render(
        <ScheduledPage
          onStartConversation={vi.fn()}
          onOpenConversation={vi.fn()}

        />
      )
    })
    await act(async () => {
      await new Promise<void>((resolve) => window.setTimeout(resolve, 0))
    })
    await vi.waitFor(() => expect(container.querySelector("button")?.textContent).toBe("a"))
    await act(async () => {
      container.querySelector<HTMLButtonElement>("button")!.click()
    })
    await act(async () => {
      await new Promise<void>((resolve) => window.setTimeout(resolve, 0))
    })
    const list = scheduleApi.list as ReturnType<typeof vi.fn>
    const status = scheduleApi.getStatus as ReturnType<typeof vi.fn>
    const listRuns = scheduleApi.listRuns as ReturnType<typeof vi.fn>
    const beforeList = list.mock.calls.length
    const beforeStatus = status.mock.calls.length
    const beforeListRuns = listRuns.mock.calls.length
    for (let seq = 1; seq <= 3; seq++) {
      const run: DesktopScheduledActivity = {
        taskId: "a",
        activitySeq: seq,
        updatedAt: seq,
        executionState: "completed",
        attentionState: "read",
        run: {
          id: "run-a",
          taskId: "a",
          cause: "scheduled",
          status: "succeeded",
          scheduledFor: 1,
          unread: false,
          createdAt: 1,
          updatedAt: seq,
        },
      }
      await act(async () => {
        useDesktopSessionStore.setState((state) => ({
          activity: {
            ...state.activity,
            scheduledRuns: { ...state.activity.scheduledRuns, "run-a": run },
          },
        }))
        await new Promise<void>((resolve) => window.setTimeout(resolve, 0))
      })
    }
    expect(list.mock.calls).toHaveLength(beforeList)
    expect(status.mock.calls).toHaveLength(beforeStatus)
    expect(listRuns.mock.calls).toHaveLength(beforeListRuns)
  })

  it("refreshes selected detail and task metadata without status polling", async () => {
    await act(async () => {
      root.render(
        <ScheduledPage
          onStartConversation={vi.fn()}
          onOpenConversation={vi.fn()}

        />
      )
    })
    await act(async () => {
      await new Promise<void>((resolve) => window.setTimeout(resolve, 0))
    })
    await act(async () => {
      container.querySelector<HTMLButtonElement>("button")!.click()
    })
    await act(async () => {
      await new Promise<void>((resolve) => window.setTimeout(resolve, 0))
    })
    await act(async () => {
      await new Promise<void>((resolve) => window.setTimeout(resolve, 0))
    })
    await vi.waitFor(() => expect(container.textContent).toContain("run-a:succeeded"))
    const list = scheduleApi.list as ReturnType<typeof vi.fn>
    const status = scheduleApi.getStatus as ReturnType<typeof vi.fn>
    const beforeList = list.mock.calls.length
    const beforeStatus = status.mock.calls.length
    runs.find((run) => run.id === "run-a")!.status = "failed"
    const changed: DesktopScheduledActivity = {
      taskId: "a",
      activitySeq: 3,
      updatedAt: 3,
      executionState: "failed",
      attentionState: "read",
      run: {
        id: "run-a",
        taskId: "a",
        cause: "scheduled",
        status: "failed",
        scheduledFor: 1,
        unread: false,
        createdAt: 1,
        updatedAt: 3,
      },
    }
    await act(async () => {
      useDesktopSessionStore.setState((state) => ({
        activity: {
          ...state.activity,
          scheduledRuns: { ...state.activity.scheduledRuns, "run-a": changed },
        },
      }))
      await new Promise<void>((resolve) => window.setTimeout(resolve, 0))
    })
    await act(async () => {
      await new Promise<void>((resolve) => window.setTimeout(resolve, 0))
    })
    await vi.waitFor(() => expect(container.textContent).toContain("run-a:failed"))
    expect(list.mock.calls).toHaveLength(beforeList + 1)
    expect(status.mock.calls).toHaveLength(beforeStatus)
  })

  it("refreshes task metadata when a run reaches a new status", async () => {
    const running: DesktopScheduledActivity = {
      taskId: "a",
      activitySeq: 1,
      updatedAt: 1,
      executionState: "running",
      attentionState: "read",
      run: {
        id: "run-a",
        taskId: "a",
        cause: "scheduled",
        status: "running",
        scheduledFor: 1,
        unread: false,
        createdAt: 1,
        updatedAt: 1,
      },
    }
    useDesktopSessionStore.setState({
      activity: { ...createActivityState(), scheduledRuns: { "run-a": running } },
    })
    await act(async () => {
      root.render(
        <ScheduledPage
          onStartConversation={vi.fn()}
          onOpenConversation={vi.fn()}

        />
      )
    })
    await act(async () => {
      await new Promise<void>((resolve) => window.setTimeout(resolve, 0))
    })
    await vi.waitFor(() =>
      expect(container.querySelector('button[data-run-count="0"]')).not.toBeNull()
    )
    tasks[0]!.runCount = 1
    const completed: DesktopScheduledActivity = {
      ...running,
      activitySeq: 2,
      updatedAt: 2,
      executionState: "completed",
      attentionState: "unread",
      run: { ...running.run, status: "succeeded", unread: true, updatedAt: 2 },
    }
    await act(async () => {
      useDesktopSessionStore.setState((state) => ({
        activity: {
          ...state.activity,
          scheduledRuns: { ...state.activity.scheduledRuns, "run-a": completed },
        },
      }))
      await new Promise<void>((resolve) => window.setTimeout(resolve, 0))
    })
    await act(async () => {
      await new Promise<void>((resolve) => window.setTimeout(resolve, 0))
    })
    await vi.waitFor(() =>
      expect(container.querySelector('button[data-run-count="1"]')?.textContent).toBe("a")
    )
  })

  it("retries a task-list update after a transient event-driven request failure", async () => {
    await act(async () => {
      root.render(
        <ScheduledPage
          onStartConversation={vi.fn()}
          onOpenConversation={vi.fn()}

        />
      )
    })
    await act(async () => {
      await new Promise<void>((resolve) => window.setTimeout(resolve, 0))
    })
    await vi.waitFor(() =>
      expect(container.querySelector('button[data-run-count="0"]')).not.toBeNull()
    )
    tasks[0]!.runCount = 1
    const list = scheduleApi.list as ReturnType<typeof vi.fn>
    list.mockRejectedValueOnce(new Error("temporary list error"))
    const run: DesktopScheduledActivity = {
      taskId: "a",
      activitySeq: 2,
      updatedAt: 2,
      executionState: "completed",
      attentionState: "unread",
      run: {
        id: "run-a",
        taskId: "a",
        cause: "scheduled",
        status: "succeeded",
        scheduledFor: 1,
        unread: true,
        createdAt: 1,
        updatedAt: 2,
      },
    }
    await act(async () => {
      useDesktopSessionStore.setState((state) => ({
        activity: {
          ...state.activity,
          scheduledRuns: { ...state.activity.scheduledRuns, "run-a": run },
        },
      }))
      await new Promise<void>((resolve) => window.setTimeout(resolve, 0))
    })
    await act(async () => {
      await vi.waitFor(() => expect(list.mock.calls).toHaveLength(3))
      await Promise.resolve()
    })
    expect(container.querySelector('button[data-run-count="1"]')?.textContent).toBe("a")
  })

  it("does not let an older manual refresh overwrite a newer event refresh", async () => {
    await act(async () => {
      root.render(
        <ScheduledPage
          onStartConversation={vi.fn()}
          onOpenConversation={vi.fn()}

        />
      )
    })
    await act(async () => {
      await new Promise<void>((resolve) => window.setTimeout(resolve, 0))
    })
    await vi.waitFor(() =>
      expect(container.querySelector('button[data-run-count="0"]')).not.toBeNull()
    )
    const list = scheduleApi.list as ReturnType<typeof vi.fn>
    let resolveOld!: (rows: typeof tasks) => void
    const oldList = new Promise<typeof tasks>((resolve) => {
      resolveOld = resolve
    })
    list.mockImplementationOnce(() => oldList)
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-run-now="a"]')!.click()
    })
    await vi.waitFor(() => expect(list.mock.calls).toHaveLength(2))
    tasks[0]!.runCount = 1
    const run: DesktopScheduledActivity = {
      taskId: "a",
      activitySeq: 2,
      updatedAt: 2,
      executionState: "completed",
      attentionState: "unread",
      run: {
        id: "run-a",
        taskId: "a",
        cause: "scheduled",
        status: "succeeded",
        scheduledFor: 1,
        unread: true,
        createdAt: 1,
        updatedAt: 2,
      },
    }
    await act(async () => {
      useDesktopSessionStore.setState((state) => ({
        activity: {
          ...state.activity,
          scheduledRuns: { ...state.activity.scheduledRuns, "run-a": run },
        },
      }))
      await new Promise<void>((resolve) => window.setTimeout(resolve, 0))
    })
    await act(async () => {
      await vi.waitFor(() => expect(list.mock.calls).toHaveLength(3))
      await Promise.resolve()
    })
    expect(container.querySelector('button[data-run-count="1"]')?.textContent).toBe("a")
    await act(async () => {
      resolveOld([{ ...tasks[0]!, runCount: 0 }, tasks[1]!])
      await Promise.resolve()
    })
    expect(container.querySelector('button[data-run-count="1"]')?.textContent).toBe("a")
  })

  it("does not apply an old response while a newer event list request is pending", async () => {
    await act(async () => {
      root.render(
        <ScheduledPage
          onStartConversation={vi.fn()}
          onOpenConversation={vi.fn()}

        />
      )
    })
    await act(async () => {
      await new Promise<void>((resolve) => window.setTimeout(resolve, 0))
    })
    await vi.waitFor(() =>
      expect(container.querySelector('button[data-run-count="0"]')).not.toBeNull()
    )
    const list = scheduleApi.list as ReturnType<typeof vi.fn>
    let resolveOld!: (rows: typeof tasks) => void
    let resolveNew!: (rows: typeof tasks) => void
    list.mockImplementationOnce(
      () =>
        new Promise<typeof tasks>((resolve) => {
          resolveOld = resolve
        })
    )
    list.mockImplementationOnce(
      () =>
        new Promise<typeof tasks>((resolve) => {
          resolveNew = resolve
        })
    )
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-run-now="a"]')!.click()
    })
    await vi.waitFor(() => expect(list.mock.calls).toHaveLength(2))
    tasks[0]!.runCount = 1
    const run: DesktopScheduledActivity = {
      taskId: "a",
      activitySeq: 2,
      updatedAt: 2,
      executionState: "completed",
      attentionState: "unread",
      run: {
        id: "run-a",
        taskId: "a",
        cause: "scheduled",
        status: "succeeded",
        scheduledFor: 1,
        unread: true,
        createdAt: 1,
        updatedAt: 2,
      },
    }
    await act(async () => {
      useDesktopSessionStore.setState((state) => ({
        activity: {
          ...state.activity,
          scheduledRuns: { ...state.activity.scheduledRuns, "run-a": run },
        },
      }))
      await new Promise<void>((resolve) => window.setTimeout(resolve, 0))
    })
    await vi.waitFor(() => expect(list.mock.calls).toHaveLength(3))
    await act(async () => {
      resolveOld([])
      await Promise.resolve()
    })
    expect(container.querySelector('button[data-run-count="0"]')?.textContent).toBe("a")
    await act(async () => {
      resolveNew(tasks.map((task) => ({ ...task })))
      await Promise.resolve()
    })
    await vi.waitFor(() =>
      expect(container.querySelector('button[data-run-count="1"]')?.textContent).toBe("a")
    )
  })

  it("resumes event-list retries when a manual refresh also fails during backoff", async () => {
    await act(async () => {
      root.render(
        <ScheduledPage
          onStartConversation={vi.fn()}
          onOpenConversation={vi.fn()}

        />
      )
    })
    await act(async () => {
      await new Promise<void>((resolve) => window.setTimeout(resolve, 0))
    })
    await vi.waitFor(() =>
      expect(container.querySelector('button[data-run-count="0"]')).not.toBeNull()
    )
    const list = scheduleApi.list as ReturnType<typeof vi.fn>
    list.mockRejectedValueOnce(new Error("event list failed"))
    list.mockRejectedValueOnce(new Error("manual list failed"))
    tasks[0]!.runCount = 1
    const run: DesktopScheduledActivity = {
      taskId: "a",
      activitySeq: 2,
      updatedAt: 2,
      executionState: "completed",
      attentionState: "unread",
      run: {
        id: "run-a",
        taskId: "a",
        cause: "scheduled",
        status: "succeeded",
        scheduledFor: 1,
        unread: true,
        createdAt: 1,
        updatedAt: 2,
      },
    }
    await act(async () => {
      useDesktopSessionStore.setState((state) => ({
        activity: {
          ...state.activity,
          scheduledRuns: { ...state.activity.scheduledRuns, "run-a": run },
        },
      }))
      await new Promise<void>((resolve) => window.setTimeout(resolve, 0))
    })
    await act(async () => {
      await vi.waitFor(() => expect(list.mock.calls).toHaveLength(2))
      await Promise.resolve()
    })
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-run-now="a"]')!.click()
    })
    await act(async () => {
      await vi.waitFor(() => expect(list.mock.calls.length).toBeGreaterThanOrEqual(3))
      await Promise.resolve()
    })
    await act(async () => {
      await vi.waitFor(() => expect(list.mock.calls.length).toBeGreaterThanOrEqual(4))
      await Promise.resolve()
    })
    expect(container.querySelector('button[data-run-count="1"]')?.textContent).toBe("a")
  })
})

describe("Scheduled task delete confirmation", () => {
  let root: Root
  let container: HTMLDivElement
  let remove: ReturnType<typeof vi.fn>

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement("div")
    document.body.append(container)
    root = createRoot(container)
    remove = vi.fn(async () => undefined)
    originalLibrary = "fixture-library-" + ++librarySequence
    scheduleApi = {
      getStatus: vi.fn(async () => ({ unread: 0 })),
      list: vi.fn(async () => [
        {
          id: "a",
          name: "每晚汇总",
          prompt: "汇总今天的提交",
          projectPaths: [],
          status: "active",
          runCount: 0,
        },
      ]),
      trigger: vi.fn(async () => undefined),
      prepareRun: vi.fn(async ({ taskId }) => ({ taskId, recovery: "original-request" })),
      listRuns: vi.fn(async () => []),
      setRunUnread: vi.fn(async () => undefined),
      remove,
    }
    connectSchedule(originalLibrary)
    useDesktopSessionStore.setState({
      activity: createActivityState(),
      selectedScheduledTaskId: null,
    })
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    controller?.abort()
    vi.clearAllMocks()
  })

  async function renderPage(): Promise<void> {
    await act(async () => {
      root.render(
        <ScheduledPage
          onStartConversation={vi.fn()}
          onOpenConversation={vi.fn()}

        />
      )
    })
    await act(async () => {
      await new Promise<void>((resolve) => window.setTimeout(resolve, 0))
    })
    await vi.waitFor(() =>
      expect(container.querySelector('button[data-delete="a"]')).not.toBeNull()
    )
  }

  function dialogButton(label: string): HTMLButtonElement {
    const button = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')
    ).find((item) => item.textContent === label)
    expect(button).toBeDefined()
    return button!
  }

  it("asks for confirmation before removing a task requested from the row", async () => {
    await renderPage()

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-delete="a"]')!.click()
    })

    expect(remove).not.toHaveBeenCalled()
    expect(document.body.textContent).toContain("删除 每晚汇总？")
    expect(document.body.textContent).toContain("操作无法撤销")

    await act(async () => {
      dialogButton("删除任务").click()
    })

    expect(remove).toHaveBeenCalledWith({ taskId: "a" }, { signal: controller!.signal })
  })

  it("asks for confirmation before removing the task shown in the detail panel", async () => {
    await renderPage()
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[data-run-count="0"]')!.click()
    })
    await act(async () => {
      await new Promise<void>((resolve) => window.setTimeout(resolve, 0))
    })

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-delete-detail="a"]')!.click()
    })

    expect(remove).not.toHaveBeenCalled()
    expect(document.body.textContent).toContain("删除 每晚汇总？")

    await act(async () => {
      dialogButton("删除任务").click()
    })

    expect(remove).toHaveBeenCalledWith({ taskId: "a" }, { signal: controller!.signal })
  })

  it("keeps the task when the confirmation is dismissed", async () => {
    await renderPage()

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-delete="a"]')!.click()
    })
    await act(async () => {
      dialogButton("取消").click()
    })

    expect(remove).not.toHaveBeenCalled()
    expect(document.querySelector('[role="alertdialog"]')).toBeNull()
  })
})
