import { z } from "zod"
import { VykorApiError } from "@rzx/client"
import { ORDINARY_PROMPT_ID_PATTERN } from "@vykor/protocol"
import {
  composerAttachmentSchema as attachment,
  composerDraftSchema as draft,
  composerRecoverySchema,
  composerSubmissionSchema as submission,
} from "@shared/business-data-schema"
import { recoveryRecord, resetBusinessDataCache } from "@renderer/lib/business-data"
import type { DesktopBusinessDataApi } from "@shared/business-data-types"
import { classifyRecoverySessions } from "@shared/legacy-composer"
import {
  composerDocument,
  sameComposerDocument,
  selectComposerDocumentText,
} from "./composer-document"
import type { ComposerDraftState } from "./composer-draft-state"
import { createEmptySessionRuntime } from "./operation-state"
import { sidebarQuery } from "./sidebar-query"
import type {
  DesktopSessionRuntime,
  DesktopSessionState,
  GoalComposerState,
  PendingPromptSubmission,
} from "./types"

const key = "vykor.desktop.composer-recovery.v1"
const transientSessions = new Set<string>()

export function markComposerSessionTransient(sessionId: string): void {
  transientSessions.add(sessionId)
}
type RecoveredComposer = ComposerDraftState & {
  sessionRuntimes: Record<string, DesktopSessionRuntime>
  goalComposersByScope: Record<string, GoalComposerState>
  pendingForks: Record<string, string | { forkID: string; recovery: string }>
}
export async function importLegacyComposerRecovery(
  classify = window.desktop.businessData.classifySessions
): Promise<void> {
  const storage = recoveryRecord({ kind: "composer" })
  const stored = await storage.read()
  const raw = localStorage.getItem(key)
  if (raw && !stored?.legacyImported) {
    let value: unknown
    try {
      value = JSON.parse(raw)
    } catch {
      throw new Error("business-data composer import INVALID_JSON")
    }
    const restored = decodeComposerRecovery(value)
    const ids = [
      ...new Set([
        ...Object.keys(restored.composerDraftsByScope)
          .filter((scope) => scope.startsWith("session:"))
          .map((scope) => scope.slice(8)),
        ...Object.keys(restored.sessionRuntimes),
      ]),
    ]
    const connection = classify ? undefined : sidebarQuery.connection
    const lookup: DesktopBusinessDataApi["classifySessions"] = classify ??
      (connection && ((ids) => classifyRecoverySessions(ids, async (id) => {
        try {
          return await connection.readSession(id)
        } catch (error) {
          if (error instanceof VykorApiError && error.status === 403) return null
          throw error
        }
      })))
    const classes: Record<string, "persistent" | "memory" | "unknown"> = Object.create(null)
    for (let offset = 0; offset < ids.length; offset += 500) {
      if (!lookup) throw new Error("无法核对旧草稿的会话。请连接原数据库后重试。")
      Object.assign(classes, await lookup(ids.slice(offset, offset + 500)))
    }
    const unresolved = ids.filter((id) => classes[id] === "unknown")
    const filtered = {
      ...restored,
      composerDraftsByScope: Object.fromEntries(
        Object.entries(restored.composerDraftsByScope).filter(
          ([scope]) =>
            scope === "new-conversation" ||
            (scope.startsWith("session:") && classes[scope.slice(8)] === "persistent")
        )
      ),
      sessionRuntimes: Object.fromEntries(
        Object.entries(restored.sessionRuntimes).filter(([id]) => classes[id] === "persistent")
      ),
    }
    connection?.signal.throwIfAborted()
    await storage.importLegacy(raw, exportComposerRecovery(filtered), unresolved)
  }
}

export async function readComposerRecovery(): Promise<RecoveredComposer> {
  return decodeComposerRecovery((await recoveryRecord({ kind: "composer" }).read())?.value)
}
export function decodeComposerRecovery(raw: unknown): RecoveredComposer {
  const result: RecoveredComposer = {
    composerDraftsByScope: {},
    sessionRuntimes: {},
    goalComposersByScope: {},
    pendingForks: {},
  }
  try {
    const envelope = z
      .object({
        version: z.literal(1),
        drafts: z.record(z.string(), z.unknown()),
        submissions: z.array(z.unknown()),
        goalRequests: composerRecoverySchema.shape.goalRequests,
        pendingForks: composerRecoverySchema.shape.pendingForks,
      })
      .safeParse(raw)
    if (!envelope.success) return result
    result.pendingForks = envelope.data.pendingForks ?? {}
    result.goalComposersByScope = Object.fromEntries(
      Object.entries(envelope.data.goalRequests ?? {})
        .filter(([scope]) => scope === "new-conversation" || scope.startsWith("session:"))
        .map(([scope, request]) => [
          scope,
          { ...request, busy: false, error: "上次目标请求的结果尚未确认，请核对后重试。" },
        ])
    )
    result.composerDraftsByScope = Object.fromEntries(
      Object.entries(envelope.data.drafts).flatMap(([scope, value]) => {
        const parsed = draft.safeParse(value)
        if (!parsed.success) return []
        return [
          [scope, { ...parsed.data, attachments: parsed.data.attachments.map(restoredAttachment) }],
        ]
      })
    )
    for (const value of envelope.data.submissions) {
      const parsed = submission.safeParse(value)
      if (!parsed.success) continue
      const { id, requireComputer } = parsed.data
      const pending: PendingPromptSubmission = {
        ...parsed.data,
        // Older clients saved Computer prompts with a reserved ID that the host rejects.
        id: requireComputer && ORDINARY_PROMPT_ID_PATTERN.test(id) ? id.slice("ordinary-".length) : id,
        content: selectComposerDocumentText(composerDocument(parsed.data.items)),
        phase: "failed",
        error: "上次发送的结果尚未确认，请核对状态后重试。",
      }
      const runtime = Object.hasOwn(result.sessionRuntimes, pending.sessionId)
        ? result.sessionRuntimes[pending.sessionId]!
        : createEmptySessionRuntime()
      result.sessionRuntimes = {
        ...result.sessionRuntimes,
        [pending.sessionId]: {
          ...runtime,
          pendingPromptSubmissions: { ...runtime.pendingPromptSubmissions, [pending.id]: pending },
        },
      }
    }
  } catch {
    /* Damaged or unavailable storage must not prevent startup. */
  }
  return result
}

function restoredAttachment(value: z.infer<typeof attachment>): z.infer<typeof attachment> {
  return {
    ...value,
    status: "failed",
    progress: null,
    error: {
      code: "attachment_source_expired",
      message: "附件来源已失效，请移除后重新添加。",
      retryable: false,
    },
  }
}

type RecoveryState = ComposerDraftState & {
  sessionRuntimes: Record<string, DesktopSessionRuntime>
} & Partial<
    Pick<
      DesktopSessionState,
      "sessions" | "archivedSessions" | "sessionView" | "goalComposersByScope" | "pendingForks"
    >
  >

export function isTransientComposerSession(state: RecoveryState, sessionId: string): boolean {
  return (
    transientSessions.has(sessionId) ||
    (state.sessionView?.session.id === sessionId &&
      state.sessionView.session.storage === "memory") ||
    [...(state.sessions ?? []), ...(state.archivedSessions ?? [])].some(
      (session) => session.id === sessionId && session.storage === "memory"
    )
  )
}

export function exportComposerRecovery(state: RecoveryState) {
  const drafts = Object.fromEntries(
    Object.entries(state.composerDraftsByScope).filter(
      ([scope, value]) =>
        !scope.startsWith("linked-chat:") &&
        !isTransientComposerSession(state, scope.replace(/^session:/, "")) &&
        (value.document.items.length ||
          value.attachments.length ||
          value.textSelections?.length ||
          value.browserAnnotations?.length)
    )
  )
  const submissions = Object.entries(state.sessionRuntimes)
    .filter(([id]) => !isTransientComposerSession(state, id))
    .flatMap(([, runtime]) => Object.values(runtime.pendingPromptSubmissions))
    .map((pending) => {
      const saved: Partial<PendingPromptSubmission> = { ...pending }
      delete saved.content
      delete saved.phase
      if (
        pending.draftDocument &&
        sameComposerDocument(pending.draftDocument, composerDocument(pending.items))
      )
        delete saved.draftDocument
      return saved
    })
  const goalRequests = Object.fromEntries(
    Object.entries(state.goalComposersByScope ?? {}).flatMap(([scope, value]) => {
      const { request, mode, maxAutoTurns, tokenBudget, creation, createdSessionId, editingGoal } =
        value
      if (
        (!request?.recovery && !request?.libraryID) ||
        request.actionInput ||
        isTransientComposerSession(state, scope.replace(/^session:/, ""))
      )
        return []
      return [
        [
          scope,
          {
            mode,
            maxAutoTurns,
            tokenBudget,
            creation,
            createdSessionId,
            ...(editingGoal
              ? { editingGoal: { id: editingGoal.id, revision: editingGoal.revision } }
              : {}),
            request: {
              id: request.id,
              fingerprint: request.fingerprint,
              recovery: request.recovery,
              libraryID: request.libraryID,
            },
          },
        ],
      ]
    })
  )
  const pendingForks = state.pendingForks ?? {}
  return {
    version: 1 as const,
    drafts,
    submissions,
    ...(Object.keys(goalRequests).length ? { goalRequests } : {}),
    ...(Object.keys(pendingForks).length ? { pendingForks } : {}),
  }
}

export async function saveComposerRecovery(state: RecoveryState): Promise<boolean> {
  try {
    await recoveryRecord({ kind: "composer" }).write(exportComposerRecovery(state))
    return true
  } catch {
    return false
  }
}

export function clearComposerRecovery(): void {
  // A data-root switch clears only runtime classification; old source copies stay intact.
  transientSessions.clear()
  resetBusinessDataCache()
}
