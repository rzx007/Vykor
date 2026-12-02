import { useEffect, useRef, useState } from "react"
import type { SessionGoal } from "@rzx/client"
import type { SessionWriteOperation, ApprovalMode } from "@vykor/protocol"
import { Button } from "@renderer/components/ui/button"
import { Input } from "@renderer/components/ui/input"
import { Textarea } from "@renderer/components/ui/textarea"
import { ordinarySessionWrite } from "@renderer/stores/desktop-session/ordinary-operation"
import { checkTemporaryOwner } from "@renderer/stores/desktop-session/ordinary-temporary"
import type { SessionReadAccess } from "@renderer/stores/desktop-session/session-observation"
import type { SidebarConnection } from "@renderer/stores/desktop-session/sidebar-query"
import {
  composerDocument,
  selectComposerDocumentText,
  type ComposerDocument,
} from "@renderer/stores/desktop-session/composer-document"
import {
  clearWebOperation,
  readWebOperations,
  reserveWebOperation,
  sameWebOperationIntent,
  webOperationID,
  type WebSessionOperation,
} from "@renderer/stores/desktop-session/web-composer-recovery"
import type { DesktopSessionRecord, DesktopSessionView } from "@shared/session-types"
import { desktopSessionRecord } from "@shared/session-view"
import { isSessionPinned } from "@renderer/stores/desktop-session/helpers"

export interface WebSessionRecovery {
  operations?: WebSessionOperation[]
}

export function WebSessionControls({
  view,
  access,
  can,
  ownerRecovery,
  editing,
  cancelEditing,
  onCreated,
  onDeleted,
  recovery,
}: {
  view: DesktopSessionView
  access: SessionReadAccess
  can(operation: SessionWriteOperation): boolean
  ownerRecovery?: string
  editing?: { sourceMessageId: string; document: ComposerDocument }
  cancelEditing(): void
  onCreated?(session: DesktopSessionRecord): void
  onDeleted?(ids: string[]): void
  recovery: WebSessionRecovery
}): React.JSX.Element {
  const { connection, signal } = access
  const [title, setTitle] = useState(view.session.title ?? "")
  const [models, setModels] = useState<Awaited<ReturnType<SidebarConnection["models"]>>>()
  const [model, setModel] = useState("")
  const [status, setStatus] = useState("")
  const [busy, setBusy] = useState(false)
  const inFlight = useRef(false)
  const [copyHistory, setCopyHistory] = useState(true)
  const [objective, setObjective] = useState("")
  const [goal, setGoal] = useState<SessionGoal | null>()
  const [tokenBudget, setTokenBudget] = useState("")
  const [goalAnswer, setGoalAnswer] = useState("")
  const [workflows, setWorkflows] =
    useState<Awaited<ReturnType<SidebarConnection["listWorkflows"]>>>()
  const [workflowText, setWorkflowText] = useState("")
  const [usage, setUsage] = useState("")
  const [records, setRecords] = useState<WebSessionOperation[]>([])
  const readRecords = () =>
    ownerRecovery
      ? (recovery.operations ?? [])
      : readWebOperations(view.libraryID!, view.session.id)
  const refreshRecords = () => {
    if (!signal.aborted) setRecords([...readRecords()])
  }
  useEffect(() => {
    const refresh = () => {
      try {
        refreshRecords()
      } catch {
        setStatus("无法读取原请求记录，请核对历史结果。")
      }
    }
    refresh()
    window.addEventListener("storage", refresh)
    return () => window.removeEventListener("storage", refresh)
    // This view owns one library/session; storage changes never replace its immutable requests.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ownerRecovery, recovery, view.libraryID, view.session.id, signal])
  async function action(perform: () => Promise<unknown>, success = "已更新"): Promise<void> {
    if (inFlight.current || signal.aborted) return
    inFlight.current = true
    setBusy(true)
    setStatus("")
    try {
      if (ownerRecovery)
        await checkTemporaryOwner(
          connection,
          {
            sessionID: view.session.id,
            recovery: ownerRecovery,
          },
          signal
        )
      signal.throwIfAborted()
      const result = await perform()
      if (!signal.aborted) setStatus(typeof result === "string" ? result : success)
    } catch (error) {
      if (!signal.aborted) setStatus(error instanceof Error ? error.message : String(error))
    } finally {
      inFlight.current = false
      if (!signal.aborted) setBusy(false)
    }
  }
  const write = <T,>(
    operation: SessionWriteOperation,
    submit: Parameters<typeof ordinarySessionWrite<T>>[3]
  ) => ordinarySessionWrite(view.session.id, operation, { recovery: ownerRecovery, access }, submit)
  const configuration = async (
    input: Omit<Parameters<SidebarConnection["configure"]>[0], "sessionID" | "libraryID">
  ) =>
    action(() =>
      write("session.configure", (client, target, options) =>
        client.configure({ ...target, ...input }, options)
      )
    )
  async function reserve(candidate: WebSessionOperation) {
    signal.throwIfAborted()
    candidate = {
      ...candidate,
      libraryID: view.libraryID!,
      input: await connection.prepare(
        { ...candidate.input, ...(ownerRecovery ? { recovery: ownerRecovery } : {}) },
        { signal, temporary: !!ownerRecovery }
      ),
    } as WebSessionOperation
    const previous =
      ownerRecovery &&
      recovery.operations?.find((record) => sameWebOperationIntent(record, candidate))
    const saved = ownerRecovery
      ? { record: previous || candidate, retry: !!previous }
      : await reserveWebOperation(candidate)
    if (ownerRecovery && !previous) (recovery.operations ??= []).push(candidate)
    refreshRecords()
    signal.throwIfAborted()
    return saved
  }
  async function confirm(record: WebSessionOperation) {
    if (ownerRecovery)
      recovery.operations = recovery.operations?.filter(
        (item) => item.kind !== record.kind || webOperationID(item) !== webOperationID(record)
      )
    else await clearWebOperation(record)
    refreshRecords()
  }
  async function runOperation(record: WebSessionOperation, retry: boolean): Promise<string> {
    signal.throwIfAborted()
    if (retry && !record.input.recovery && !("libraryID" in record.input && record.input.libraryID))
      throw new Error("原请求缺少原会话库，请保留记录并核对结果。")
    if (record.kind === "fork") {
      const fork = await write("session.fork", (client, _target, options) =>
        client.fork(record.input, options)
      )
      signal.throwIfAborted()
      await confirm(record)
      if (!signal.aborted) onCreated?.(desktopSessionRecord(fork))
      return "分支已核实"
    }
    if (record.kind === "edit") {
      if (!view.inputs.some((input) => input.id === record.input.id))
        await connection.editLatestPrompt(record.input, { signal })
      signal.throwIfAborted()
      await confirm(record)
      if (!signal.aborted && editing?.sourceMessageId === record.input.sourceMessageId)
        cancelEditing()
      return "编辑已受理"
    }
    if (retry) {
      const receipt = await connection.goalRequest(
        {
          ...(await connection.prepare(record.input, { signal })),
          requestID: record.input.requestId,
        },
        { signal }
      )
      signal.throwIfAborted()
      if (receipt?.status === "completed" || receipt?.status === "failed") {
        const latest = await connection.goal({ sessionID: record.input.sessionID }, { signal })
        signal.throwIfAborted()
        setGoal(latest)
        await confirm(record)
        return receipt.status === "completed"
          ? "目标请求已核实"
          : "原目标请求已核实失败，已读取最新目标，可修正后重新提交。"
      }
      // Pending may mean dispatch-retry; only the daemon can resume it safely under the original ID.
      if (receipt && receipt.status !== "pending")
        throw new Error("原目标请求状态未知，请稍后核对。")
    }
    const next =
      record.kind === "goal.create"
        ? await connection.createGoal(record.input, { signal })
        : record.kind === "goal.update"
          ? await connection.updateGoal(record.input, { signal })
          : await connection.applyGoalAction(record.input, { signal })
    signal.throwIfAborted()
    setGoal(next)
    await confirm(record)
    return "目标请求已核实"
  }
  const submitOperation = (build: () => WebSessionOperation) =>
    action(async () => {
      const saved = await reserve(build())
      return runOperation(saved.record, saved.retry)
    })
  const budget = () => {
    const value = Number(tokenBudget)
    if (tokenBudget && (!Number.isSafeInteger(value) || value < 1))
      throw new Error("目标预算须为正整数。")
    return tokenBudget ? value : null
  }
  const submittedEdit = useRef<ComposerDocument | undefined>(undefined)
  useEffect(() => {
    if (!editing || submittedEdit.current === editing.document) return
    submittedEdit.current = editing.document
    void submitOperation(() => {
      const inputID = view.messages.find(
        (message) => message.id === editing.sourceMessageId
      )?.inputId
      const input = view.inputs.find((item) => item.id === inputID)
      return {
        kind: "edit",
        input: {
          sessionID: view.session.id,
          id: crypto.randomUUID(),
          sourceMessageId: editing.sourceMessageId,
          items: [
            ...editing.document.items.filter((item) => item.type !== "text"),
            { type: "text", text: selectComposerDocumentText(editing.document) },
          ],
          attachments: [...(input?.attachments ?? [])]
            .sort((a, b) => a.seq - b.seq)
            .map(({ assetId, intent, displayName }) => ({ assetId, intent, displayName })),
        },
      }
    })
    // The transcript has already collected one immutable edited document.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing])
  return (
    <>
      <details className="my-2 rounded border p-2 text-sm">
        <summary>会话操作</summary>
        <div className="mt-2 grid gap-2">
          {can("session.rename") && (
            <form
              className="flex gap-2"
              aria-label="重命名会话"
              onSubmit={(event) => {
                event.preventDefault()
                void action(() =>
                  write("session.rename", (client, target, options) =>
                    client.rename({ ...target, title }, options)
                  )
                )
              }}
            >
              <Input
                aria-label="会话名称"
                value={title}
                onChange={(event) => setTitle(event.target.value)}
              />
              <Button size="sm" type="submit" disabled={busy || !title.trim()}>
                重命名
              </Button>
            </form>
          )}
          <div className="flex flex-wrap gap-2">
            {can("session.pin") && (
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() =>
                  void action(() =>
                    write("session.pin", (client, target, options) =>
                      client.pin({ ...target, pinned: !isSessionPinned(view.session) }, options)
                    )
                  )
                }
              >
                {isSessionPinned(view.session) ? "取消置顶" : "置顶会话"}
              </Button>
            )}
            {can("session.fork") && (
              <>
                <label className="flex items-center gap-1">
                  <input
                    type="checkbox"
                    aria-label="复制历史消息"
                    checked={copyHistory}
                    onChange={(event) => setCopyHistory(event.target.checked)}
                  />
                  复制历史消息
                </label>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() =>
                    void submitOperation(() => ({
                      kind: "fork",
                      input: {
                        sessionID: view.session.id,
                        forkID: `fork-${crypto.randomUUID()}`,
                        copyHistory,
                      },
                    }))
                  }
                >
                  分支会话
                </Button>
              </>
            )}
            {can("session.archive") && view.session.status !== "archived" && (
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() =>
                  void action(() =>
                    write("session.archive", (client, target, options) =>
                      client.archive(target, options)
                    )
                  )
                }
              >
                归档会话
              </Button>
            )}
            {can("session.compact") && (
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() =>
                  void action(() =>
                    write("session.compact", (client, target, options) =>
                      client.compact(target, options)
                    )
                  )
                }
              >
                压缩上下文
              </Button>
            )}
            {can("session.delete") && !ownerRecovery && (
              <Button
                size="sm"
                variant="destructive"
                disabled={busy}
                onClick={() =>
                  void action(async () => {
                    const ids = await write("session.delete", (client, target, options) =>
                      client.delete(target, options)
                    )
                    if (!signal.aborted) onDeleted?.(ids)
                  })
                }
              >
                删除会话
              </Button>
            )}
          </div>
          {can("session.configure") && (
            <details
              onToggle={(event) => {
                if (!event.currentTarget.open || models) return
                void action(
                  async () =>
                    setModels(await connection.models({ sessionID: view.session.id }, { signal })),
                  "已读取模型"
                )
              }}
            >
              <summary>模型与执行设置</summary>
              <div className="mt-2 grid gap-2">
                <label>
                  模型{" "}
                  <select
                    aria-label="会话模型"
                    value={model}
                    onChange={(event) => setModel(event.target.value)}
                    className="rounded border bg-background p-1"
                  >
                    <option value="">选择模型</option>
                    {models?.models.map((item, index) => (
                      <option key={index} value={String(index)}>
                        {item.label} · {item.provider}
                      </option>
                    ))}
                  </select>
                </label>
                <Button
                  size="sm"
                  disabled={busy || !model}
                  onClick={() => {
                    const selected = models?.models[Number(model)]
                    if (selected)
                      void configuration({ model: selected.id, provider: selected.provider })
                  }}
                >
                  应用模型
                </Button>
                <label>
                  审批{" "}
                  <select
                    aria-label="审批模式"
                    disabled={busy}
                    defaultValue=""
                    onChange={(event) =>
                      void configuration({ permissionMode: event.target.value as ApprovalMode })
                    }
                  >
                    <option value="" disabled>
                      选择审批方式
                    </option>
                    <option value="ask">每次询问</option>
                    <option value="full_access">完全访问</option>
                  </select>
                </label>
                <label>
                  工作模式{" "}
                  <select
                    aria-label="工作模式"
                    disabled={busy}
                    defaultValue=""
                    onChange={(event) =>
                      void configuration({ workMode: event.target.value as "plan" | "execute" })
                    }
                  >
                    <option value="" disabled>
                      选择工作方式
                    </option>
                    <option value="plan">规划</option>
                    <option value="execute">执行</option>
                  </select>
                </label>
                <label>
                  思考强度{" "}
                  <select
                    aria-label="思考强度"
                    disabled={busy}
                    defaultValue=""
                    onChange={(event) => void configuration({ effort: event.target.value })}
                  >
                    <option value="" disabled>
                      选择思考强度
                    </option>
                    {["low", "medium", "high", "xhigh"].map((value) => (
                      <option key={value}>{value}</option>
                    ))}
                  </select>
                </label>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() =>
                    void configuration({
                      pluginAutoSelectionEnabled: false,
                      clearActivePlugin: true,
                    })
                  }
                >
                  关闭自动插件选择
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() => void configuration({ pluginAutoSelectionEnabled: true })}
                >
                  开启自动插件选择
                </Button>
              </div>
            </details>
          )}
          <details>
            <summary>目标与工作流</summary>
            <div className="mt-2 grid gap-2">
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() =>
                  void action(async () => {
                    const next = await connection.goal({ sessionID: view.session.id }, { signal })
                    setGoal(next)
                    if (next) setObjective(next.objective)
                  }, "已读取目标")
                }
              >
                查看目标
              </Button>
              {goal && (
                <p>
                  {goal.objective} · {goal.status}
                </p>
              )}
              {can("goal.write") && (
                <>
                  <Textarea
                    aria-label="会话目标"
                    value={objective}
                    onChange={(event) => setObjective(event.target.value)}
                  />
                  <Input
                    type="number"
                    min="1"
                    aria-label="目标 token 预算"
                    placeholder="可选 token 预算"
                    value={tokenBudget}
                    onChange={(event) => setTokenBudget(event.target.value)}
                  />
                  {goal?.wait?.kind === "user" && (
                    <>
                      <p>{goal.wait.question}</p>
                      <Textarea
                        aria-label="目标问题回复"
                        value={goalAnswer}
                        onChange={(event) => setGoalAnswer(event.target.value)}
                      />
                    </>
                  )}
                  <Button
                    size="sm"
                    disabled={busy || !objective.trim()}
                    onClick={() =>
                      void submitOperation(() => {
                        const target = {
                          sessionID: view.session.id,
                          requestId: crypto.randomUUID(),
                          objective,
                        }
                        return goal
                          ? {
                              kind: "goal.update",
                              input: {
                                ...target,
                                goalID: goal.id,
                                expectedRevision: goal.revision,
                              },
                            }
                          : {
                              kind: "goal.create",
                              input: { ...target, ...(budget() ? { tokenBudget: budget()! } : {}) },
                            }
                      })
                    }
                  >
                    {goal ? "更新目标" : "创建目标"}
                  </Button>
                  {goal && (
                    <div className="flex flex-wrap gap-2">
                      {(["pause", "resume", "cancel", "budget", "cancel_resume"] as const).map(
                        (kind) => (
                          <Button
                            key={kind}
                            size="sm"
                            variant="outline"
                            disabled={busy}
                            onClick={() =>
                              void submitOperation(() => ({
                                kind: "goal.action",
                                input: {
                                  sessionID: view.session.id,
                                  goalID: goal.id,
                                  expectedRevision: goal.revision,
                                  requestId: crypto.randomUUID(),
                                  action: kind,
                                  ...(kind === "budget" ? { tokenBudget: budget() } : {}),
                                  ...(kind === "resume" && goal.wait?.kind === "user"
                                    ? {
                                        questionId: goal.wait.questionId,
                                        response: goalAnswer,
                                        objectiveVersion: goal.objectiveVersion,
                                      }
                                    : {}),
                                },
                              }))
                            }
                          >
                            {
                              {
                                pause: "暂停目标",
                                resume: "继续目标",
                                cancel: "取消目标",
                                budget: "更新目标预算",
                                cancel_resume: "取消排队继续",
                              }[kind]
                            }
                          </Button>
                        )
                      )}
                    </div>
                  )}
                </>
              )}
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() =>
                  void action(
                    async () =>
                      setWorkflows(
                        await connection.listWorkflows({ sessionID: view.session.id }, { signal })
                      ),
                    "已读取工作流"
                  )
                }
              >
                查看工作流
              </Button>
              {workflows?.jobs.map((job) => (
                <div key={job.id} className="flex gap-2">
                  <span>
                    {job.label} · {job.status}
                  </span>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() =>
                      void action(async () =>
                        setWorkflowText(
                          (
                            await connection.readWorkflow(
                              { sessionID: view.session.id, jobID: job.id },
                              { signal }
                            )
                          ).text
                        )
                      )
                    }
                  >
                    读取工作流
                  </Button>
                  {can("workflow.cancel") && job.capabilities.cancel && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={() =>
                        void action(async () => {
                          await write("workflow.cancel", (client, target, options) =>
                            client.cancelWorkflow({ ...target, jobID: job.id }, options)
                          )
                          setWorkflows(
                            await connection.listWorkflows(
                              { sessionID: view.session.id },
                              { signal }
                            )
                          )
                        })
                      }
                    >
                      取消工作流
                    </Button>
                  )}
                </div>
              ))}
              {workflowText && <pre className="whitespace-pre-wrap">{workflowText}</pre>}
            </div>
          </details>
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() =>
              void action(async () => {
                const { snapshot } = await connection.contextUsage(
                  { sessionID: view.session.id, refresh: true },
                  { signal }
                )
                const context = snapshot as {
                  estimatedInputTokens?: number
                  contextWindow?: number
                }
                setUsage(
                  `上下文用量：${context.estimatedInputTokens ?? "未知"}${context.contextWindow ? ` / ${context.contextWindow}` : ""}`
                )
              }, "已读取上下文用量")
            }
          >
            查看上下文用量
          </Button>
          {usage && <p>{usage}</p>}
        </div>
      </details>
      {records.map((record) => (
        <div
          key={record.kind + webOperationID(record)}
          data-operation-id={webOperationID(record)}
          className="my-1 flex items-center gap-2 text-sm"
        >
          <span className="truncate">
            {record.kind === "edit"
              ? selectComposerDocumentText(composerDocument(record.input.items))
              : record.kind === "fork"
                ? "分支结果待核对"
                : record.kind === "goal.action"
                  ? record.input.action
                  : record.input.objective}
          </span>
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => void action(() => runOperation(record, true))}
          >
            {record.kind === "edit"
              ? "核对原编辑"
              : record.kind === "fork"
                ? "核对原分支"
                : "核对原目标请求"}
          </Button>
        </div>
      ))}
      {editing && (
        <Button size="sm" variant="ghost" disabled={busy} onClick={cancelEditing}>
          取消编辑
        </Button>
      )}
      {status && (
        <p role="status" className="text-sm">
          {status}
        </p>
      )}
    </>
  )
}
