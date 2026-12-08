import { pluginAppModelContexts } from "@renderer/components/desktop/shell/plugin-apps/plugin-app-model-context"
import { desktopPermissionReplyTarget, readSkillInstallRequest } from "@vykor/protocol"
import { isComputerPromptSession } from "@shared/computer-types"
import {
  formatBrowserAnnotationContext,
  readBrowserAnnotationContext,
  stripBrowserAnnotationContext,
} from "@renderer/components/desktop/tools/browser/browser-annotation-context"
import { selectSessionInterrupting } from "./selectors"
import { errorMessage } from "./error-state"
import { createPromptSubmissionSender } from "./prompt-submission"
import { markComposerSessionTransient } from "./composer-recovery"
import { latestSessionRecord, sessionPermissionMode } from "./helpers"
import {
  beginOperation,
  createEmptySessionRuntime,
  failOperation,
  removeOperation,
} from "./operation-state"
import {
  classifyFollowUps,
  classifyPromptPlacement,
  FOLLOW_UP_TARGET_UNAVAILABLE,
  removePendingPromptSubmission,
  updatePendingPromptSubmission,
} from "./pending-prompt-state"
import type {
  DesktopSessionRuntime,
  DesktopStoreContext,
  PendingPromptEdit,
  PendingPromptSubmission,
  PromptActions,
} from "./types"
import {
  composerDocument,
  sameComposerDocument,
  selectComposerDocumentText,
} from "./composer-document"
import { sidebarQuery } from "./sidebar-query"
import { usesDirectSessionRead } from "./session-observation"
import { ordinaryPromptInput } from "./ordinary-prompt"
import { ordinarySessionWrite } from "./ordinary-operation"

interface PromptActionsContext extends DesktopStoreContext {
  scheduleSelectedProjectGitRefresh: (force: boolean) => void
}

export function createPromptActions(context: PromptActionsContext): PromptActions {
  const { get, set } = context
  const editsInFlight = new Map<string, Promise<void>>()
  return {
    ...createPromptSubmissionSender(context),
    async retryPromptSubmission(inputId, targetSessionId, access) {
      const sessionId = targetSessionId ?? get().activeSessionId
      if (
        !sessionId ||
        get().pendingModeChanges[sessionId] ||
        selectSessionInterrupting(get(), sessionId)
      )
        return
      const pending = get().sessionRuntimes[sessionId]?.pendingPromptSubmissions[inputId]
      if (pending) await get().submitPromptSubmission(pending, "retry", access)
    },
    async restoreFollowUp(inputId, target) {
      const sessionId = target?.sessionId ?? get().activeSessionId
      const view = target?.view ?? get().sessionView
      if (!sessionId || view?.session.id !== sessionId) return false
      const input = view.inputs.find((item) => item.id === inputId)
      const pending = get().sessionRuntimes[sessionId]?.pendingPromptSubmissions[inputId]
      if (input) {
        if (classifyFollowUps(view).get(inputId) !== "failed") return false
      } else {
        if (pending?.error !== FOLLOW_UP_TARGET_UNAVAILABLE) return false
        if (pending.libraryID) {
          const connection = sidebarQuery.connection
          if (
            !connection ||
            (await connection.reconcilePrompt(ordinaryPromptInput(pending))).status !==
              "not_admitted"
          )
            return false
        } else {
          const access = get().sessionReadAccess
          if (usesDirectSessionRead(view.session) || access?.sessionID !== sessionId || access.signal.aborted)
            return false
          if (await access.connection.hasPromptInput({ sessionID: sessionId, inputID: inputId }, access.signal))
            return false
        }
        if (get().sessionRuntimes[sessionId]?.pendingPromptSubmissions[inputId]?.phase !== "failed")
          return false
      }
      const scope = `session:${sessionId}`
      const items = input?.items.filter(
        (item) =>
          !(
            target &&
            item.type === "context" &&
            item.kind === "conversation" &&
            item.id === view.session.parentId
          )
      )
      const restored = pending?.draftDocument ?? composerDocument(items ?? pending?.items ?? [])
      const current = get().composerDraftsByScope[scope]?.document
      if (!current?.items.length || !sameComposerDocument(current, restored)) {
        get().setComposerDraftDocument(
          scope,
          current?.items.length
            ? composerDocument([
                ...current.items,
                { type: "text", text: "\n\n" },
                ...restored.items,
              ])
            : restored
        )
      }
      replaceRuntime(sessionId, (runtime) =>
        removeOperation(
          {
            ...runtime,
            pendingPromptSubmissions: removePendingPromptSubmission(
              runtime.pendingPromptSubmissions,
              inputId
            ),
          },
          inputId
        )
      )
      return true
    },
    dismissPromptSubmission(inputId, targetSessionId) {
      const sessionId = targetSessionId ?? get().activeSessionId
      if (!sessionId) return
      replaceRuntime(sessionId, (runtime) =>
        removeOperation(
          {
            ...runtime,
            pendingPromptSubmissions: updatePendingPromptSubmission(
              runtime.pendingPromptSubmissions,
              inputId,
              (value) => ({ ...value, dismissed: true })
            ),
          },
          inputId
        )
      )
    },
    async sendMessage(content, options) {
      const document = options?.document ?? composerDocument([{ type: "text", text: content }])
      const items = [...(options?.contextItems ?? []), ...document.items]
      const prompt = selectComposerDocumentText({ ...document, items })
      const sessionId = options?.target?.sessionId ?? get().activeSessionId
      if (options?.target?.view?.session.storage === "memory")
        markComposerSessionTransient(options.target.sessionId)
      if (
        sessionId &&
        (get().pendingModeChanges[sessionId] || selectSessionInterrupting(get(), sessionId))
      )
        return
      const appContexts = pluginAppModelContexts.forSession(sessionId ?? null)
      const browserAnnotationContext = formatBrowserAnnotationContext(
        get().composerDraftsByScope[`session:${sessionId}`]?.browserAnnotations ?? []
      )
      const attachmentDrafts = [...(options?.attachments ?? [])]
      if (!sessionId || attachmentDrafts.some((attachment) => attachment.status !== "ready")) return
      const attachments = attachmentDrafts.flatMap((attachment) =>
        attachment.assetId && attachment.mediaType
          ? [
              {
                assetId: attachment.assetId,
                intent: "auto" as const,
                displayName: attachment.displayName,
                mediaType: attachment.mediaType,
                sizeBytes: attachment.sizeBytes,
              },
            ]
          : []
      )
      if (
        attachments.length !== attachmentDrafts.length ||
        (!hasMeaningfulItems(items) &&
          attachments.length === 0 &&
          appContexts.length === 0 &&
          !browserAnnotationContext)
      ) {
        return
      }

      const delivery = options?.delivery ?? "queue"
      const expectedActiveRunId = options?.expectedActiveRunId
      if (delivery === "steer" && !expectedActiveRunId)
        throw new Error("当前回复已切换，请确认后重新发送。")
      const current = get()
      const runtime = getSessionRuntime(current, sessionId)
      const view = options?.target ? options.target.view : current.sessionView
      const targetSession =
        options?.target &&
        latestSessionRecord(
          current.sessions.find((session) => session.id === sessionId),
          view?.session
        )
      const permissionMode = targetSession
        ? sessionPermissionMode(targetSession, current.defaultPermissionMode)
        : current.selectedPermissionMode
      const findMatching = () =>
        Object.values(getSessionRuntime(get(), sessionId).pendingPromptSubmissions).find(
          (submission) =>
            submission.phase !== "accepted" &&
            (submission.browserAnnotationContext ?? null) === browserAnnotationContext &&
            submission.content === prompt &&
            JSON.stringify(submission.pluginAppContextIds ?? []) ===
              JSON.stringify(appContexts.map((entry) => entry.id)) &&
            sameInputItems(submission.items, items) &&
            sameAttachmentSnapshot(submission.attachments, attachments)
        )
      const originalAccess = options?.target?.access ?? current.sessionReadAccess
      const retryMatching = async (matching: PendingPromptSubmission) => {
        if (
          (matching.delivery ?? "queue") !== delivery ||
          matching.expectedActiveRunId !== expectedActiveRunId
        ) {
          throw new Error("这条消息还有一次发送待核对，请先处理发送记录。")
        }
        if (
          matching.phase === "failed" &&
          (get().pendingModeChanges[sessionId] || selectSessionInterrupting(get(), sessionId))
        )
          return
        await get().submitPromptSubmission(
          matching,
          matching.phase === "failed" ? "retry" : undefined,
          originalAccess ?? null
        )
      }
      const matching = findMatching()
      if (matching) return retryMatching(matching)
      const session =
        view?.session.id === sessionId
          ? view.session
          : current.sessions.find((item) => item.id === sessionId)
      const ordinary = usesDirectSessionRead(session)
      if (
        ordinary &&
        ((!session && originalAccess?.sessionID !== sessionId) ||
          (!options?.target &&
            current.activeSessionId === sessionId &&
            view?.session.id !== sessionId))
      )
        throw new Error(current.sessionReadError ?? "请先读取当前会话。")
      const interactiveUiEnabled =
        ordinary &&
        delivery !== "steer" &&
        (await window.desktop?.settings?.getInteractiveUiEnabled?.().catch(() => false)) === true
      const requireComputer =
        ordinary &&
        session &&
        isComputerPromptSession(session) &&
        !readSkillInstallRequest(items) &&
        !appContexts.length &&
        delivery !== "steer" &&
        expectedActiveRunId === undefined &&
        (await window.desktop?.computer?.getSettings?.())?.enabled === true
      const direct = ordinary && !requireComputer
      let libraryID = ordinary && view?.session.id === sessionId ? view.libraryID : undefined
      const connection = originalAccess?.connection ?? sidebarQuery.connection
      if (direct && !connection) throw new Error("请连接普通会话以核对原会话库。")
      libraryID ??= direct
        ? (originalAccess?.libraryID ?? (await connection?.writeAccess())?.libraryID)
        : undefined
      const prepared = direct
        ? await connection!.prepare(
            { sessionID: sessionId, recovery: originalAccess?.recovery },
            {
              signal: originalAccess?.signal,
              temporary: session?.storage === "memory",
            }
          )
        : undefined
      const concurrent = findMatching()
      if (concurrent) return retryMatching(concurrent)
      const submission: PendingPromptSubmission = {
        ...(libraryID ? { libraryID } : {}),
        ...(prepared ? { recovery: prepared.recovery } : {}),
        ...(interactiveUiEnabled ? { interactiveUiEnabled } : {}),
        ...(requireComputer ? { requireComputer } : {}),
        browserAnnotationContext,
        ...(delivery === "steer" ? { delivery, expectedActiveRunId } : {}),
        id: (libraryID ? "ordinary-" : "") + globalThis.crypto.randomUUID(),
        sessionId,
        content: prompt,
        ...(appContexts.length
          ? { pluginAppContextIds: appContexts.map((entry) => entry.id) }
          : {}),
        items,
        draftDocument: document,
        ...(options?.draftTextSelectionIds?.length
          ? { draftTextSelectionIds: options.draftTextSelectionIds }
          : {}),
        draftAttachmentIds: attachmentDrafts.map((attachment) => attachment.draftId),
        attachments,
        createdAt: Date.now(),
        phase: "submitting",
        placement:
          delivery === "steer" && permissionMode === "full_access"
            ? "transcript"
            : classifyPromptPlacement(view, runtime, sessionId),
      }

      return get().submitPromptSubmission(submission, undefined, originalAccess ?? null)
    },

    async editLatestMessage(
      sourceMessageId,
      content,
      document = composerDocument([{ type: "text", text: content }])
    ) {
      const current = get()
      const sessionId = current.activeSessionId
      if (sessionId && current.pendingModeChanges[sessionId]) return
      const sourceMessage = current.sessionView?.messages.find(
        (message) => message.id === sourceMessageId && message.role === "user"
      )
      const sourceInput = sourceMessage?.inputId
        ? current.sessionView?.inputs.find((input) => input.id === sourceMessage.inputId)
        : undefined
      const items = stripBrowserAnnotationContext(document.items, sourceInput?.items)
      const prompt = selectComposerDocumentText({ ...document, items })
      const sourceText = selectComposerDocumentText(
        composerDocument(sourceInput?.items ?? document.items)
      )
      const sourceContext = readBrowserAnnotationContext(sourceText)
      const browserAnnotationContext = sourceContext
        ? sourceText.slice(sourceContext.text.length)
        : null
      const attachments = [...(sourceInput?.attachments ?? [])]
        .sort((left, right) => left.seq - right.seq)
        .map(({ assetId, intent, displayName }) => ({ assetId, intent, displayName }))
      if (
        (!hasMeaningfulItems(items) && attachments.length === 0 && !browserAnnotationContext) ||
        !sourceMessageId ||
        !sessionId
      )
        return

      const runtime = getSessionRuntime(current, sessionId)
      const edit: PendingPromptEdit =
        runtime.pendingPromptEdit?.sourceMessageId === sourceMessageId &&
        sameInputItems(runtime.pendingPromptEdit.items, items) &&
        sameAttachmentSnapshot(runtime.pendingPromptEdit.attachments, attachments)
          ? runtime.pendingPromptEdit
          : {
              browserAnnotationContext,
              id: globalThis.crypto.randomUUID(),
              sessionId,
              sourceMessageId,
              content: prompt,
              items,
              attachments,
            }
      const existing = editsInFlight.get(edit.id)
      if (existing) return existing

      replaceRuntime(sessionId, (currentRuntime) =>
        beginOperation(
          { ...currentRuntime, pendingPromptEdit: edit },
          {
            id: edit.id,
            kind: "edit-prompt",
            sessionId,
            target: sourceMessageId,
            startedAt: Date.now(),
          }
        )
      )
      const request = submitEdit(sessionId)
      editsInFlight.set(edit.id, request)
      void request
        .finally(() => {
          editsInFlight.delete(edit.id)
        })
        .catch(() => undefined)
      return request

      async function submitEdit(sessionId: string): Promise<void> {
        try {
          const connection = current.sessionReadAccess?.connection ?? sidebarQuery.connection
          if (!connection) throw new Error("请重新连接原会话。")
          edit.recovery ??= (
            await connection.prepare(
              { sessionID: sessionId, recovery: current.sessionReadAccess?.recovery },
              { temporary: current.sessionView?.session.storage === "memory" }
            )
          ).recovery
          await ordinarySessionWrite(
            sessionId,
            "prompt.edit",
            {
              recovery: edit.recovery,
              access: current.sessionReadAccess,
              isCurrent: () =>
                get().sessionReadAccess === current.sessionReadAccess &&
                get().activeSessionId === sessionId,
            },
            (connection, target, options) =>
              connection.editLatestPrompt(
                {
                  ...target,
                  id: edit.id,
                  items: edit.browserAnnotationContext
                    ? [...edit.items, { type: "text", text: edit.browserAnnotationContext }]
                    : edit.items,
                  sourceMessageId,
                  attachments,
                },
                options
              )
          )
          if (!get().sessionRuntimes[sessionId]) return
          replaceRuntime(sessionId, (currentRuntime) =>
            removeOperation(
              currentRuntime.pendingPromptEdit?.id === edit.id
                ? { ...currentRuntime, pendingPromptEdit: null }
                : currentRuntime,
              edit.id
            )
          )
        } catch (error) {
          if (!get().sessionRuntimes[sessionId]) return
          const message = errorMessage(error)
          const confirmed = getSessionRuntime(get(), sessionId).pendingPromptEdit?.id !== edit.id
          replaceRuntime(sessionId, (currentRuntime) =>
            confirmed
              ? removeOperation(currentRuntime, edit.id)
              : failOperation(currentRuntime, edit.id, message, Date.now())
          )
          if (!confirmed) throw error
        } finally {
          const runtime = get().sessionRuntimes[sessionId]
          if (runtime?.operations[edit.id] && runtime.pendingPromptEdit?.id !== edit.id)
            replaceRuntime(sessionId, (value) => removeOperation(value, edit.id))
          context.scheduleSelectedProjectGitRefresh(true)
        }
      }
    },

    async interrupt(target) {
      const state = get()
      const sessionId = target?.sessionId ?? state.activeSessionId
      if (!sessionId) return
      const view = target ? target.view : state.sessionView
      const access =
        target?.access ??
        (state.sessionReadAccess?.sessionID === sessionId ? state.sessionReadAccess : undefined)
      const expectedRunId =
        view?.session.id === sessionId
          ? (view.runs.find((run) => run.status === "running")?.id ??
            view.runs.find((run) => run.status === "pending")?.id)
          : undefined
      const alreadyPending = Object.values(getSessionRuntime(get(), sessionId).operations).some(
        (operation) =>
          operation.kind === "interrupt-run" &&
          operation.target === expectedRunId &&
          operation.phase === "pending"
      )
      if (alreadyPending) return
      const nativePending = Object.values(
        getSessionRuntime(state, sessionId).pendingPromptSubmissions
      ).some((input) => input.requireComputer && input.phase === "submitting")
      if (!expectedRunId && !nativePending) return
      const operationId = globalThis.crypto.randomUUID()
      replaceRuntime(sessionId, (runtime) =>
        beginOperation(runtime, {
          id: operationId,
          kind: "interrupt-run",
          sessionId,
          target: expectedRunId,
          startedAt: Date.now(),
        })
      )
      try {
        if (!expectedRunId && nativePending) {
          access?.signal.throwIfAborted()
          await window.desktop.sessions.cancelPendingComputerPrompt(sessionId)
        }
        if (expectedRunId) {
          const result = await ordinarySessionWrite(
            sessionId,
            "interrupt",
            {
              access,
              isCurrent: () => !!target || get().activeSessionId === sessionId,
            },
            (connection, input, options) =>
              connection.interrupt({ ...input, expectedRunId }, options)
          )
          if (!result.interrupted)
            replaceRuntime(sessionId, (runtime) => removeOperation(runtime, operationId))
        }
        if (!get().sessionRuntimes[sessionId]) return
        // A targeted stop remains pending until the session stream confirms that run ended.
        if (!expectedRunId)
          replaceRuntime(sessionId, (runtime) => removeOperation(runtime, operationId))
      } catch (error) {
        if (!get().sessionRuntimes[sessionId]) return
        const message = errorMessage(error)
        const confirmed = !getSessionRuntime(get(), sessionId).operations[operationId]
        replaceRuntime(sessionId, (runtime) =>
          confirmed
            ? removeOperation(runtime, operationId)
            : failOperation(runtime, operationId, message, Date.now())
        )
      }
    },

    async replyPermission(
      permissionId,
      status,
      decision = "once",
      answer,
      targetSessionId,
      target
    ) {
      const state = get()
      const sessionId = targetSessionId ?? state.activeSessionId
      if (!sessionId || !permissionId) return
      const operationId = `${sessionId}:${permissionId}`
      const view = target?.view ?? state.sessionView
      const access =
        target?.access ??
        (state.sessionReadAccess?.sessionID === sessionId ? state.sessionReadAccess : undefined)
      const permission =
        view?.session.id === sessionId
          ? view.permissions.find((item) => item.id === permissionId)
          : undefined
      if (!permission || permission.status !== "pending") return
      const previous = getSessionRuntime(get(), sessionId).operations[operationId]
      if (previous?.phase === "pending") return
      replaceRuntime(sessionId, (runtime) =>
        beginOperation(runtime, {
          id: operationId,
          kind: "reply-permission",
          sessionId,
          target: permissionId,
          startedAt: Date.now(),
        })
      )
      try {
        if (decision !== "once") throw new Error("审批仅支持本次批准或拒绝。")
        if (permission.payload.computerApproval === true) {
          access?.signal.throwIfAborted()
          await window.desktop.sessions.replyComputerPermission({ sessionId, permissionId, status })
        } else {
          const origin = desktopPermissionReplyTarget(permission)
          if (!origin) throw new Error("无法核对这项审批的原始运行。")
          await ordinarySessionWrite(
            sessionId,
            "permission.reply",
            {
              access,
              isCurrent: () => !!target || get().activeSessionId === sessionId,
            },
            async (connection, input, options) => {
              if (previous?.phase === "failed") {
                if (!view?.libraryID || await connection.library(options) !== view.libraryID)
                  throw new Error("无法核对原会话库的审批结果。")
                const latest = await connection.readPermission(sessionId, permissionId, options.signal)
                const latestOrigin = latest && desktopPermissionReplyTarget(latest)
                if (latest?.status !== "pending" || latestOrigin?.runID !== origin.runID ||
                    latestOrigin.sessionID !== origin.sessionID)
                  throw new Error("原审批已处理或失效，等待会话更新。")
                options.signal.throwIfAborted()
              }
              return connection.replyPermission(
                {
                  ...input,
                  requestID: permissionId,
                  runID: origin.runID,
                  status,
                  decision,
                  ...(answer !== undefined ? { answer } : {}),
                },
                options
              )
            }
          )
        }
        if (!get().sessionRuntimes[sessionId]) return
        replaceRuntime(sessionId, (runtime) => removeOperation(runtime, operationId))
      } catch (error) {
        if (!get().sessionRuntimes[sessionId]) return
        const message = errorMessage(error)
        const confirmed = !getSessionRuntime(get(), sessionId).operations[operationId]
        replaceRuntime(sessionId, (runtime) =>
          confirmed
            ? removeOperation(runtime, operationId)
            : failOperation(runtime, operationId, message, Date.now())
        )
      }
    },
  }

  function replaceRuntime(
    sessionId: string,
    update: (runtime: DesktopSessionRuntime) => DesktopSessionRuntime
  ): void {
    set((state) => {
      const runtime = update(getSessionRuntime(state, sessionId))
      const next = {
        sessionRuntimes: { ...state.sessionRuntimes, [sessionId]: runtime },
      }
      return next
    })
  }
}

function sameAttachmentSnapshot(
  left: readonly { assetId: string }[],
  right: readonly { assetId: string }[]
): boolean {
  return (
    left.length === right.length &&
    left.every((attachment, index) => attachment.assetId === right[index]?.assetId)
  )
}

function sameInputItems(
  left: readonly import("@shared/session-types").SessionUserInputItem[],
  right: readonly import("@shared/session-types").SessionUserInputItem[]
): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

function hasMeaningfulItems(
  items: readonly import("@shared/session-types").SessionUserInputItem[]
): boolean {
  return items.some((item) => item.type !== "text" || item.text.trim().length > 0)
}

function getSessionRuntime(
  state: Pick<import("./types").DesktopSessionState, "sessionRuntimes">,
  sessionId: string
): DesktopSessionRuntime {
  return state.sessionRuntimes[sessionId] ?? createEmptySessionRuntime()
}
