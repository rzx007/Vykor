import type { CreateDesktopSessionInput, DesktopSessionRecord } from "@shared/session-types"
import { isComputerPromptSession } from "@shared/computer-types"
import { formatBrowserAnnotationContext } from "@renderer/components/desktop/tools/browser/browser-annotation-context"
import { errorMessage } from "./error-state"
import { formatSessionTitle, resolveProjectForSession, upsertSession } from "./helpers"
import {
  acknowledgeOperation,
  beginOperation,
  bindOperationToSession,
  createEmptySessionRuntime,
  failOperation,
} from "./operation-state"
import { settlePromptSubmission } from "./prompt-submission"
import { saveComposerRecovery } from "./composer-recovery"
import { createOrdinarySession } from "./ordinary-creation"
import { usesDirectSessionRead } from "./session-observation"
import { sidebarQuery } from "./sidebar-query"
import { desktopSessionRecord } from "@shared/session-view"
import {
  migrateComposerScope,
  NEW_CONVERSATION_SCOPE,
  sessionComposerScope,
} from "./composer-draft-state"
import { composerDocument, sameComposerDocument, selectComposerDocumentText } from "./composer-document"
import type { DesktopStoreContext, PendingPromptSubmission, SessionActions } from "./types"

interface StartSessionContext extends DesktopStoreContext {
  scheduleSelectedProjectGitRefresh: (force: boolean) => void
}

export function createStartSessionAction(
  context: StartSessionContext,
  controls: {
    navigationGeneration: () => number
    advancePrimaryNavigation: () => number
    openPrimarySession: (sessionId: string) => Promise<"applied" | "cancelled" | "failed">
  }
): SessionActions["startSession"] {
  const { get, set } = context

  return async (content, options) => {
    if (get().pendingModeChanges.new) return null
    const saved = options?.resumeCreationSessionId
      ? Object.values(get().sessionRuntimes[options.resumeCreationSessionId]?.pendingPromptSubmissions ?? {})
        .find(value => value.creation && value.phase !== "accepted")
      : undefined
    if (options?.resumeCreationSessionId && !saved) return null
    const document = options?.document ?? composerDocument([{ type: "text", text: content }])
    const items = [...(options?.contextItems ?? []), ...document.items]
    const prompt = selectComposerDocumentText({ ...document, items })
    const browserAnnotationContext = formatBrowserAnnotationContext(
      get().composerDraftsByScope[NEW_CONVERSATION_SCOPE]?.browserAnnotations ?? []
    )
    const attachmentDrafts = [...(options?.attachments ?? [])]
    if (attachmentDrafts.some((attachment) => attachment.status !== "ready")) return null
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
    if (attachments.length !== attachmentDrafts.length) return null
    const {
      selectedProject,
      workspaceMode,
      selectedModel,
      selectedProvider,
      defaultModel,
      defaultProvider,
      newSessionModes,
      selectedEffort,
    } = get()
    const model = saved?.creation?.model ?? selectedModel ?? defaultModel
    const provider = saved ? saved.creation?.provider : selectedProvider ?? defaultProvider
    if (
      (!hasMeaningfulItems(items) && attachments.length === 0 && !browserAnnotationContext) ||
      Object.values(get().newConversationRuntime.operations).some(
        (operation) => operation.kind === "create-session" && operation.phase === "pending"
      )
    )
      return null
    if (!saved && workspaceMode === "project" && !selectedProject) {
      return null
    }
    if (!model) {
      return null
    }

    const navigationOwnerGeneration = controls.navigationGeneration()
    const ordinary = usesDirectSessionRead()
    const computerEnabled = !saved && ordinary &&
      (await window.desktop.computer?.getSettings?.())?.enabled === true
    const direct = !!saved || ordinary && !attachments.length && !browserAnnotationContext &&
      items.every(item => item.type === "text") && !selectedEffort &&
      !newSessionModes.permissionMode && !newSessionModes.workMode &&
      (await window.desktop.settings?.getInteractiveUiEnabled?.().catch(() => false)) !== true && !computerEnabled
    let recovered = saved
    if (direct) {
      await get().restoreComposerRecovery()
      if (!get().composerRecoveryReady) throw new Error("草稿恢复尚未完成，本次未提交。")
      recovered ??= Object.values(get().sessionRuntimes).flatMap(value => Object.values(value.pendingPromptSubmissions))
        .find(value => value.phase !== "accepted" && value.creation &&
          value.creation.projectId === (workspaceMode === "project" ? selectedProject?.id : undefined) &&
          value.creation.model === model && value.creation.provider === (provider ?? undefined) &&
          (!options?.taskLocation || value.creation.location === options.taskLocation) &&
          sameComposerDocument(document, value.draftDocument ?? composerDocument(value.items)))
    }
    if (controls.navigationGeneration() !== navigationOwnerGeneration ||
        Object.values(get().newConversationRuntime.operations).some(
          operation => operation.kind === "create-session" && operation.phase === "pending"
        )) return null
    const promptSubmissionId = recovered?.id ?? (direct ? "ordinary-" : "") + globalThis.crypto.randomUUID()
    const createOperation = {
      id: promptSubmissionId,
      kind: "create-session" as const,
      sessionId: null,
      startedAt: Date.now(),
    }
    let startedSessionId: string | null = null
    let pendingSubmission: PendingPromptSubmission | null = null
    set((state) => {
      const newConversationRuntime = beginOperation(state.newConversationRuntime, createOperation)
      return {
        newConversationRuntime,
      }
    })
    try {
      const project = !recovered && workspaceMode === "project" && selectedProject
        ? await resolveProjectForSession(selectedProject, set)
        : null
      const runtime = {
        model,
        ...(provider ? { provider } : {}),
        ...newSessionModes,
        ...(selectedEffort ? { effort: selectedEffort } : {}),
      }
      const sessionInput: CreateDesktopSessionInput = project
        ? {
            ...runtime,
            projectId: project.id,
            ...(options?.taskLocation ? { taskLocation: options.taskLocation } : {}),
            cwd: selectedProject?.path ?? project.path,
          }
        : runtime
      let session: DesktopSessionRecord
      let prepared = recovered
      if (direct) {
        const connection = sidebarQuery.connection
        const access = await connection?.writeAccess()
        if (!connection || !access?.libraryID || !access.operations.includes("create.reconcile") ||
            !recovered && (!access.operations.includes("prompt.reconcile") ||
              !access.operations.includes("create") || !access.operations.includes("prompt")))
          throw new Error("当前 daemon 或会话凭据未开放普通会话创建和发送。")
        if (!recovered && !project && !access.outsideProject)
          throw new Error("当前会话凭据未授权受管项目外工作区。")
        const creation = recovered?.creation ?? {
          libraryID: access.libraryID,
          sessionID: "ordinary-" + globalThis.crypto.randomUUID(),
          projectId: project?.id,
          location: project ? options?.taskLocation ??
            (await window.desktop.gitSettings?.readPreferences?.())?.defaultTaskLocation ?? "current" : "current" as const,
          model,
          provider: provider ?? undefined,
        }
        if (creation.libraryID !== access.libraryID) throw new Error("请连接原会话库并核对创建结果。")
        const record: PendingPromptSubmission = prepared ?? {
          creation, libraryID: creation.libraryID, sessionId: creation.sessionID, id: promptSubmissionId,
          content: prompt, items, draftDocument: document, attachments: [],
          createdAt: Date.now(), phase: "submitting", placement: "transcript",
        }
        prepared = record
        const created = await createOrdinarySession(connection, creation, {
          retry: recovered !== undefined,
          save: async () => {
            set(state => {
              const runtime = state.sessionRuntimes[record.sessionId] ?? createEmptySessionRuntime()
              return { sessionRuntimes: { ...state.sessionRuntimes, [record.sessionId]: {
                ...runtime, pendingPromptSubmissions: { ...runtime.pendingPromptSubmissions, [record.id]: record },
              } } }
            })
            return await saveComposerRecovery(get())
          },
        })
        session = desktopSessionRecord(created.session)
      } else {
        session = await window.desktop.sessions.create(sessionInput)
      }
      startedSessionId = session.id
      // 创建第一个提交
      const firstSubmission: PendingPromptSubmission = prepared ? { ...prepared, creation: undefined } : {
        ...(computerEnabled && isComputerPromptSession(session) ? { requireComputer: true } : {}),
        browserAnnotationContext,
        id: promptSubmissionId,
        sessionId: session.id,
        content: prompt,
        items,
        draftDocument: document,
        draftAttachmentIds: attachmentDrafts.map((attachment) => attachment.draftId),
        attachments,
        createdAt: Date.now(),
        phase: "submitting",
        placement: "transcript",
      }
      pendingSubmission = firstSubmission
      // 判断是否拥有当前页面
      let ownsCurrentPage = false
      let openedNavigation: number | undefined
      set((state) => {
        const ownsNewConversationRuntime =
          state.newConversationRuntime.operations[promptSubmissionId]?.phase === "pending"
        ownsCurrentPage =
          navigationOwnerGeneration === controls.navigationGeneration() &&
          ownsNewConversationRuntime
        if (ownsCurrentPage) openedNavigation = controls.advancePrimaryNavigation()
        const bound = ownsNewConversationRuntime
          ? bindOperationToSession(
              state.newConversationRuntime,
              state.sessionRuntimes[session.id] ?? createEmptySessionRuntime(),
              promptSubmissionId,
              session.id
            )
          : {
              source: state.newConversationRuntime,
              target: bindOperationToSession(
                beginOperation(createEmptySessionRuntime(), createOperation),
                state.sessionRuntimes[session.id] ?? createEmptySessionRuntime(),
                promptSubmissionId,
                session.id
              ).target,
            }
        const runtime = {
          ...bound.target,
          pendingPromptSubmissions: {
            ...bound.target.pendingPromptSubmissions,
            [promptSubmissionId]: firstSubmission,
          },
        }
        const acknowledgedRuntime = acknowledgeOperation(runtime, promptSubmissionId, Date.now())
        const draft = state.composerDraftsByScope[NEW_CONVERSATION_SCOPE]?.document
        const composerState = ownsNewConversationRuntime &&
          (!recovered || draft && sameComposerDocument(draft, recovered.draftDocument ?? composerDocument(recovered.items)))
          ? migrateComposerScope(
              { composerDraftsByScope: state.composerDraftsByScope },
              NEW_CONVERSATION_SCOPE,
              sessionComposerScope(session.id)
            )
          : { composerDraftsByScope: state.composerDraftsByScope }
        return {
          sessions: upsertSession(state.sessions, session),
          newConversationRuntime: bound.source,
          sessionRuntimes: {
            ...state.sessionRuntimes,
            [session.id]: acknowledgedRuntime,
          },
          ...composerState,
          ...(ownsCurrentPage
            ? {
                activeSessionId: session.id,
                newSessionModes: {},
              }
            : {}),
        }
      })
      const openResult = ownsCurrentPage
        ? await controls.openPrimarySession(session.id)
        : "cancelled"
      if (openResult === "failed") {
        const openError = Object.values(get().sessionRuntimes[session.id]?.operations ?? {}).find(
          (operation) => operation.kind === "open-session" && operation.phase === "failed"
        )
        throw new Error(openError?.error ?? "无法打开新会话")
      }
      // Switching pages keeps the runtime; confirmed deletion removes it.
      if (!get().sessionRuntimes[session.id]) return null
      const computerAccess = openResult === "applied" && openedNavigation === controls.navigationGeneration()
        ? get().sessionReadAccess : null
      await get().submitPromptSubmission(firstSubmission, recovered ? "retry" : undefined, computerAccess ?? null)
      // 设置会话标题
      const title = firstSubmission.content
        ? formatSessionTitle(firstSubmission.content)
        : [...(attachments[0]?.displayName || "新对话")].slice(0, 20).join("")
      set((state) => {
        if (!state.sessions.some((candidate) => candidate.id === session.id)) return state
        const titledSession = { ...session, title, updatedAt: Date.now() }
        return {
          sessions: upsertSession(state.sessions, titledSession),
          sessionView:
            state.sessionView?.session.id === session.id
              ? {
                  ...state.sessionView,
                  session: { ...state.sessionView.session, title },
                }
              : state.sessionView,
        }
      })
    } catch (error) {
      const message = errorMessage(error)
      const confirmed = pendingSubmission
        ? settlePromptSubmission(context, pendingSubmission, message)
        : false
      if (!startedSessionId) {
        set((state) => ({
          newConversationRuntime: failOperation(
            state.newConversationRuntime,
            promptSubmissionId,
            message,
            Date.now()
          ),
        }))
      }
      if (confirmed) return startedSessionId
      throw error
    } finally {
      context.scheduleSelectedProjectGitRefresh(true)
    }
    return startedSessionId
  }
}

function hasMeaningfulItems(
  items: readonly import("@shared/session-types").SessionUserInputItem[]
): boolean {
  return items.some((item) => item.type !== "text" || item.text.trim().length > 0)
}
