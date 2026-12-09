import type { OrdinarySessionCreateInput } from "@rzx/client"
import { readSkillInstallRequest } from "@vykor/protocol"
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
import { sidebarQuery } from "./sidebar-query"
import { desktopSessionRecord } from "@shared/session-view"
import {
  migrateComposerScope,
  NEW_CONVERSATION_SCOPE,
  sessionComposerScope,
} from "./composer-draft-state"
import {
  composerDocument,
  sameComposerDocument,
  selectComposerDocumentText,
} from "./composer-document"
import type { DesktopStoreContext, PendingPromptSubmission, SessionActions } from "./types"

interface StartSessionContext extends DesktopStoreContext {
  scheduleSelectedProjectGitRefresh: (force: boolean) => void
}

export function createStartSessionAction(
  context: StartSessionContext,
  controls: {
    navigationGeneration: () => number
    projectSelection: () => number
    ownsProjectSelection: (generation: number) => boolean
    advancePrimaryNavigation: () => number
    openPrimarySession: (sessionId: string) => Promise<"applied" | "cancelled" | "failed">
  }
): SessionActions["startSession"] {
  const { get, set } = context

  return async (content, options) => {
    if (get().pendingModeChanges.new) return null
    const saved = options?.resumeCreationSessionId
      ? Object.values(
          get().sessionRuntimes[options.resumeCreationSessionId]?.pendingPromptSubmissions ?? {}
        ).find((value) => value.creation && value.phase !== "accepted")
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
    const provider = saved ? saved.creation?.provider : (selectedProvider ?? defaultProvider)
    if (
      (!saved &&
        !hasMeaningfulItems(items) &&
        attachments.length === 0 &&
        !browserAnnotationContext) ||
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
    const projectSelection = controls.projectSelection()
    const connection = sidebarQuery.connection
    if (!connection) throw new Error("请连接普通会话库，原草稿已保留。")
    const originalLibrary = connection.library().catch(() => undefined)
    const computerEnabled =
      !saved && !readSkillInstallRequest(items) &&
      (await window.desktop?.computer?.getSettings?.())?.enabled === true
    const interactiveUiEnabled =
      !saved &&
      (await window.desktop?.settings?.getInteractiveUiEnabled?.().catch(() => false)) === true
    let recovered = saved
    await get().restoreComposerRecovery()
    if (!get().composerRecoveryReady) throw new Error("草稿恢复尚未完成，本次未提交。")
    recovered ??= Object.values(get().sessionRuntimes)
      .flatMap((value) => Object.values(value.pendingPromptSubmissions))
      .find(
        (value) =>
          value.phase !== "accepted" &&
          value.creation &&
          value.creation.projectId ===
            (workspaceMode === "project" ? selectedProject?.id : undefined) &&
          value.creation.model === model &&
          value.creation.provider === (provider ?? undefined) &&
          value.creation.effort === (selectedEffort ?? undefined) &&
          value.creation.permissionMode === newSessionModes.permissionMode &&
          value.creation.workMode === newSessionModes.workMode &&
          (!options?.taskLocation || value.creation.location === options.taskLocation) &&
          (value.browserAnnotationContext ?? null) === browserAnnotationContext &&
          JSON.stringify(value.items) === JSON.stringify(items) &&
          JSON.stringify(value.attachments) === JSON.stringify(attachments) &&
          sameComposerDocument(document, value.draftDocument ?? composerDocument(value.items))
      )
    if (
      Object.values(get().newConversationRuntime.operations).some(
        (operation) => operation.kind === "create-session" && operation.phase === "pending"
      )
    )
      return null
    const createOperation = {
      id: recovered?.id ?? "ordinary-" + globalThis.crypto.randomUUID(),
      kind: "create-session" as const,
      sessionId: null,
      startedAt: Date.now(),
    }
    let startedSessionId: string | null = null
    let pendingCreation: PendingPromptSubmission | undefined
    let pendingSubmission: PendingPromptSubmission | null = null
    const ownsSelection = () =>
      controls.navigationGeneration() === navigationOwnerGeneration &&
      controls.ownsProjectSelection(projectSelection) &&
      sidebarQuery.connection === connection
    if (ownsSelection())
      set((state) => {
        const newConversationRuntime = beginOperation(state.newConversationRuntime, createOperation)
        return {
          newConversationRuntime,
        }
      })
    try {
      const assertCurrent = () => {
        if (!ownsSelection()) throw new Error("原会话选择已切换，本次请求已保留。请核对后重试。")
      }
      if (selectedProject?.localOnly) assertCurrent()
      const project =
        !recovered && workspaceMode === "project" && selectedProject
          ? await resolveProjectForSession(selectedProject, set)
          : null
      const runtime = {
        model,
        ...(provider ? { provider } : {}),
        ...newSessionModes,
        ...(selectedEffort ? { effort: selectedEffort } : {}),
      }
      const libraryID = recovered?.libraryID ?? (await originalLibrary)
      if (!libraryID) throw new Error("请连接普通会话库，原草稿已保留。")
      const creation: OrdinarySessionCreateInput =
        recovered?.creation ??
        (await connection.prepare({
          sessionID: "ordinary-" + globalThis.crypto.randomUUID(),
          projectId: project?.id,
          location: project
            ? (options?.taskLocation ??
              (await window.desktop?.gitSettings?.readPreferences?.())?.defaultTaskLocation ??
              "current")
            : "current",
          ...runtime,
        }))
      const requireComputer =
        !recovered &&
        computerEnabled &&
        (creation.workMode ??
          (await connection.models({ projectId: creation.projectId })).workMode) !== "plan"
      const record: PendingPromptSubmission = recovered ?? {
        creation,
        recovery: creation.recovery,
        libraryID,
        sessionId: creation.sessionID,
        id: requireComputer ? globalThis.crypto.randomUUID() : createOperation.id,
        ...(requireComputer ? { requireComputer: true } : {}),
        ...(interactiveUiEnabled ? { interactiveUiEnabled: true } : {}),
        browserAnnotationContext,
        content: prompt,
        items,
        draftDocument: document,
        attachments,
        draftAttachmentIds: attachmentDrafts.map((attachment) => attachment.draftId),
        createdAt: Date.now(),
        phase: "submitting",
        placement: "transcript",
      }
      pendingCreation = record
      const created = await createOrdinarySession(connection, creation, {
        retry: recovered !== undefined,
        requiredOperations: ["prompt", "prompt.reconcile"],
        assertCurrent,
        save: async () => {
          set((state) => {
            const runtime = state.sessionRuntimes[record.sessionId] ?? createEmptySessionRuntime()
            return {
              sessionRuntimes: {
                ...state.sessionRuntimes,
                [record.sessionId]: {
                  ...runtime,
                  pendingPromptSubmissions: {
                    ...runtime.pendingPromptSubmissions,
                    [record.id]: record,
                  },
                },
              },
            }
          })
          return await saveComposerRecovery(get())
        },
      })
      const session = desktopSessionRecord(created.session)
      startedSessionId = session.id
      const firstSubmission: PendingPromptSubmission = {
        ...record,
        sessionId: session.id,
        creation: undefined,
      }
      pendingSubmission = firstSubmission
      // 判断是否拥有当前页面
      let ownsCurrentPage = false
      let openedNavigation: number | undefined
      set((state) => {
        const ownsNewConversationRuntime =
          state.newConversationRuntime.operations[createOperation.id]?.phase === "pending"
        ownsCurrentPage = ownsSelection() && ownsNewConversationRuntime
        if (ownsCurrentPage) openedNavigation = controls.advancePrimaryNavigation()
        const bound = ownsNewConversationRuntime
          ? bindOperationToSession(
              state.newConversationRuntime,
              state.sessionRuntimes[session.id] ?? createEmptySessionRuntime(),
              createOperation.id,
              session.id
            )
          : {
              source: state.newConversationRuntime,
              target: bindOperationToSession(
                beginOperation(createEmptySessionRuntime(), createOperation),
                state.sessionRuntimes[session.id] ?? createEmptySessionRuntime(),
                createOperation.id,
                session.id
              ).target,
            }
        const runtime = {
          ...bound.target,
          pendingPromptSubmissions: {
            ...bound.target.pendingPromptSubmissions,
            [firstSubmission.id]: firstSubmission,
          },
        }
        const acknowledgedRuntime = acknowledgeOperation(runtime, createOperation.id, Date.now())
        const draft = state.composerDraftsByScope[NEW_CONVERSATION_SCOPE]?.document
        const composerState =
          ownsCurrentPage &&
          (!recovered ||
            (draft &&
              sameComposerDocument(
                draft,
                recovered.draftDocument ?? composerDocument(recovered.items)
              )))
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
      const computerAccess =
        openResult === "applied" && openedNavigation === controls.navigationGeneration()
          ? get().sessionReadAccess
          : null
      await get().submitPromptSubmission(
        firstSubmission,
        recovered ? "retry" : undefined,
        computerAccess ?? null
      )
      // 设置会话标题
      const title = firstSubmission.content
        ? formatSessionTitle(firstSubmission.content)
        : [...(firstSubmission.attachments[0]?.displayName || "新对话")].slice(0, 20).join("")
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
        set((state) => {
          const creation = pendingCreation
          const runtime = creation && state.sessionRuntimes[creation.sessionId]
          return {
            newConversationRuntime: failOperation(
              state.newConversationRuntime,
              createOperation.id,
              message,
              Date.now()
            ),
            ...(creation && runtime?.pendingPromptSubmissions[creation.id]
              ? {
                  sessionRuntimes: {
                    ...state.sessionRuntimes,
                    [creation.sessionId]: {
                      ...runtime,
                      pendingPromptSubmissions: {
                        ...runtime.pendingPromptSubmissions,
                        [creation.id]: { ...creation, phase: "failed", error: message },
                      },
                    },
                  },
                }
              : {}),
          }
        })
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
