import { clearSubmittedDraft, selectDraftAttachments, sessionComposerScope } from "./composer-draft-state"
import { releaseSubmittedAttachmentDrafts } from "./attachment-upload"
import { pluginAppModelContexts } from "@renderer/components/desktop/shell/plugin-apps/plugin-app-model-context"
import { isTransientComposerSession, saveComposerRecovery } from "./composer-recovery"
import { errorMessage } from "./error-state"
import { submitOrdinaryPrompt } from "./ordinary-prompt"
import { sidebarQuery } from "./sidebar-query"
import {
  acknowledgeOperation,
  beginOperation,
  createEmptySessionRuntime,
  failOperation,
  removeOperation,
} from "./operation-state"
import {
  FOLLOW_UP_TARGET_UNAVAILABLE,
  isTranscriptFollowUp,
  removePendingPromptSubmission,
  updatePendingPromptSubmission,
} from "./pending-prompt-state"
import type { DesktopSessionRuntime, DesktopStoreContext, PendingPromptSubmission, PromptActions } from "./types"

// All prompt entry points use the same durable identity, in-flight result and settlement.
export function createPromptSubmissionSender(
  context: DesktopStoreContext & {
    scheduleSelectedProjectGitRefresh: (force: boolean) => void
  }
): Pick<PromptActions, "submitPromptSubmission" | "waitForPromptSubmissions"> {
  const { get, set } = context
  const inFlight = new Map<string, { sessionId: string; request: Promise<void> }>()
  return { submitPromptSubmission, waitForPromptSubmissions }

  async function waitForPromptSubmissions(sessionId: string): Promise<void> {
    for (;;) {
      const pending = [...inFlight.values()].filter(item => item.sessionId === sessionId).map(item => item.request)
      if (!pending.length) return
      await Promise.all(pending)
    }
  }

  function submitPromptSubmission(...[pending, mode, computerAccess = get().sessionReadAccess]: Parameters<PromptActions["submitPromptSubmission"]>) {
    const existing = inFlight.get(pending.id)
    if (existing) return existing.request
    if (pending.phase === "accepted") return Promise.resolve()
    set((state) => {
      const runtime = state.sessionRuntimes[pending.sessionId] ?? createEmptySessionRuntime()
      const submitting: DesktopSessionRuntime = {
        ...runtime,
        pendingPromptSubmissions: {
          ...runtime.pendingPromptSubmissions,
          [pending.id]: { ...pending, phase: "submitting", dismissed: false, error: undefined },
        },
      }
      return {
        sessionRuntimes: {
          ...state.sessionRuntimes,
          [pending.sessionId]:
            runtime.operations[pending.id]?.kind === "create-session"
              ? submitting
              : beginOperation(submitting, {
                  id: pending.id,
                  kind: "send-prompt",
                  sessionId: pending.sessionId,
                  startedAt: Date.now(),
                }),
        },
      }
    })
    const request = send()
    inFlight.set(pending.id, { sessionId: pending.sessionId, request })
    void request
      .finally(() => {
        if (inFlight.get(pending.id)?.request === request) inFlight.delete(pending.id)
      })
      .catch(() => undefined)
    return request

    async function send(): Promise<void> {
      try {
        if (pending.libraryID && !pending.requireComputer) {
          const connection = computerAccess?.connection ?? sidebarQuery.connection
          if (!connection) throw new Error("请连接原会话库并核对发送结果。")
          const receipt = await submitOrdinaryPrompt(connection, pending, {
            retry: mode === "retry",
            signal: computerAccess?.signal,
            assertCurrent: () => {
              if (computerAccess?.sessionID !== pending.sessionId || computerAccess.signal.aborted ||
                  sidebarQuery.connection !== connection)
                throw new Error("原会话选择已切换或撤权，原发送记录已保留。请核对后重试。")
            },
            prepareAppContexts: pending.pluginAppContextIds?.length ? async () => {
              if (!window.desktop?.pluginApps?.preparePromptContexts) throw new Error("插件上下文缺少宿主授权。")
              return window.desktop.pluginApps.preparePromptContexts({ sessionID: pending.sessionId,
                libraryID: pending.libraryID!, inputID: pending.id, contextIDs: pending.pluginAppContextIds!,
              })
            } : undefined,
            save: async () => {
              if (isTransientComposerSession(get(), pending.sessionId)) return true
              await get().restoreComposerRecovery()
              const state = get()
              return state.composerRecoveryReady &&
                state.sessionRuntimes[pending.sessionId]?.pendingPromptSubmissions[pending.id] !== undefined &&
                await saveComposerRecovery(state)
            },
          })
          if (sidebarQuery.connection === connection && receipt.inputID === pending.id) {
            settlePromptSubmission(context, pending)
            if (get().activeSessionId === pending.sessionId) await get().resyncActiveSessionSnapshot()
          }
          return
        }
        if (!pending.requireComputer)
          throw new Error("旧发送记录缺少普通会话库身份。请核对历史记录，原草稿已保留。")
        if (!window.desktop?.sessions) throw new Error("当前页面没有电脑操作宿主，请核对原请求。")
        const assertComputerSelection = () => {
          if (!computerAccess || computerAccess.signal.aborted ||
              computerAccess.sessionID !== pending.sessionId || get().sessionReadAccess !== computerAccess)
            throw new Error("电脑操作的会话已切换或断开，请在当前会话核对并重试。")
          return computerAccess
        }
        const checkComputerLibrary = async () => {
          if (!pending.requireComputer || !pending.libraryID) return
          const access = assertComputerSelection()
          const identity = await access.connection.library({ signal: access.signal })
          assertComputerSelection()
          if (identity !== pending.libraryID) throw new Error("电脑操作需要在原会话库核对后重试。")
        }
        const enableInteractiveUi = pending.delivery !== "steer" && (
          pending.interactiveUiEnabled === true || (mode !== "retry" &&
            (await window.desktop.settings?.getInteractiveUiEnabled?.().catch(() => false)) === true)
        )
        let accepted = false
        if (mode === "retry") {
          const access = assertComputerSelection()
          if (!pending.libraryID) throw new Error("旧发送记录缺少原会话库身份。请核对历史，原草稿已保留。")
          await checkComputerLibrary()
          accepted = await access.connection.hasPromptInput({
            sessionID: pending.sessionId,
            inputID: pending.id,
          }, access.signal)
          assertComputerSelection()
        }
        if (!get().sessionRuntimes[pending.sessionId]) return
        const current =
          get().sessionRuntimes[pending.sessionId]?.pendingPromptSubmissions[pending.id]
        if (!accepted && current && current.phase !== "accepted") {
          if (enableInteractiveUi && !current.interactiveUiEnabled) {
            set((state) => {
              const runtime = state.sessionRuntimes[pending.sessionId]!
              return {
                sessionRuntimes: {
                  ...state.sessionRuntimes,
                  [pending.sessionId]: {
                    ...runtime,
                    pendingPromptSubmissions: updatePendingPromptSubmission(
                      runtime.pendingPromptSubmissions,
                      pending.id,
                      (submission) => ({ ...submission, interactiveUiEnabled: true })
                    ),
                  },
                },
              }
            })
          }
          // A failed write must prevent admission, otherwise a restart could lose the original ID.
          if (!isTransientComposerSession(get(), pending.sessionId)) {
            await get().restoreComposerRecovery()
            if (!get().sessionRuntimes[pending.sessionId]?.pendingPromptSubmissions[pending.id]) return
            if (!get().composerRecoveryReady) {
              throw new Error("草稿恢复尚未完成，本次未提交。请在后台连接后重试。")
            }
            if (!(await saveComposerRecovery(get()))) {
              throw new Error("无法保存发送记录，本次未提交。请释放本机存储空间后重试。")
            }
          }
          if (!get().sessionRuntimes[pending.sessionId]?.pendingPromptSubmissions[pending.id]) return
          const request: Parameters<typeof window.desktop.sessions.sendPrompt>[0] = {
            id: pending.id,
            sessionId: pending.sessionId,
            ...(enableInteractiveUi ? { interactiveUiEnabled: true } : {}),
            ...(current.requireComputer ? { requireComputer: true } : {}),
            ...(current.delivery === undefined ? {} : { delivery: current.delivery }),
            ...(current.expectedActiveRunId === undefined ? {} : { expectedActiveRunId: current.expectedActiveRunId }),
            items: current.browserAnnotationContext
              ? [...current.items, { type: "text", text: current.browserAnnotationContext }]
              : current.items,
            ...(pending.pluginAppContextIds?.length
              ? { pluginAppContextIds: pending.pluginAppContextIds }
              : {}),
            attachments: pending.attachments.map(({ assetId, intent, displayName }) => ({
              assetId,
              intent,
              displayName,
            })),
          }
          if (current.requireComputer) {
            assertComputerSelection()
            await checkComputerLibrary()
          }
          await window.desktop.sessions.sendPrompt(request)
        }
        settlePromptSubmission(context, pending)
        if (accepted && get().activeSessionId === pending.sessionId)
          await get().resyncActiveSessionSnapshot()
      } catch (error) {
        const message = errorMessage(error)
        const feedback = pending.delivery === "steer" && /active_run_changed|steer_delivery_failed|targeting an active Run/.test(message)
          ? FOLLOW_UP_TARGET_UNAVAILABLE
          : message
        if (!settlePromptSubmission(context, pending, feedback)) throw feedback === message ? error : new Error(feedback)
      } finally {
        context.scheduleSelectedProjectGitRefresh(true)
      }
    }
  }
}

export function settlePromptSubmission(
  context: DesktopStoreContext,
  pending: PendingPromptSubmission,
  error?: string
): boolean {
  const { get, set } = context
  const scope = sessionComposerScope(pending.sessionId)
  const previousAttachments = selectDraftAttachments(get(), scope)
  const runtime = get().sessionRuntimes[pending.sessionId]
  if (!runtime) return error === undefined
  const current = runtime.pendingPromptSubmissions[pending.id]
  const confirmed =
    !current ||
    current.phase === "accepted" ||
    Boolean(
      get().sessionView?.session.id === pending.sessionId &&
      (!pending.libraryID || get().sessionView?.libraryID === pending.libraryID) &&
      get().sessionView?.inputs.some((input) => input.id === pending.id)
    )
  const accepted = error === undefined || confirmed
  if (accepted)
    for (const id of pending.pluginAppContextIds ?? []) pluginAppModelContexts.remove(id)
  set((state) => {
    const currentRuntime = state.sessionRuntimes[pending.sessionId]
    if (!currentRuntime) return state
    if (!accepted && current?.phase === "failed" && current.error === error) return state
    let next = {
      ...currentRuntime,
      pendingPromptSubmissions: updatePendingPromptSubmission(
        currentRuntime.pendingPromptSubmissions,
        pending.id,
        (value) => ({
          ...value,
          phase: accepted ? "accepted" : "failed",
          error: accepted ? undefined : error,
        })
      ),
    }
    if (accepted) {
      next =
        error === undefined
          ? acknowledgeOperation(next, pending.id, Date.now())
          : removeOperation(next, pending.id)
      // Auxiliary streams also reconcile direct follow-ups with the final transcript message.
      if (state.activeSessionId !== pending.sessionId && !isTranscriptFollowUp(pending))
        next = removeOperation(
          {
            ...next,
            pendingPromptSubmissions: removePendingPromptSubmission(
              next.pendingPromptSubmissions,
              pending.id
            ),
          },
          pending.id
        )
    } else if (error !== undefined && next.operations[pending.id]?.kind !== "create-session")
      next = failOperation(next, pending.id, error, Date.now())
    return {
      ...(accepted && current && current.phase !== "accepted" ? clearSubmittedDraft(state, pending) : {}),
      sessionRuntimes: { ...state.sessionRuntimes, [pending.sessionId]: next },
    }
  })
  if (accepted) releaseSubmittedAttachmentDrafts(previousAttachments, selectDraftAttachments(get(), scope))
  return accepted
}
