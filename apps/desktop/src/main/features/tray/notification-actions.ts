import { randomBytes, randomUUID } from "node:crypto"
import { Notification } from "electron"
import { parseGoalActionInput, type VykorClient } from "@rzx/client"
import { desktopPermissionReplyTarget } from "@vykor/protocol"
import type { TrayNotificationOptions } from "../../../shared/ipc-channels"
import { getDesktopPreferences, patchDesktopPreferences } from "../settings/desktop-preferences"
import type { DesktopNotificationTarget } from "../settings/desktop-preferences-storage"

let getClient: (() => Promise<VykorClient>) | undefined
let openSession: ((sessionId: string, libraryID: string) => void) | undefined
const inFlight = new Set<string>()
export interface NotificationSessionAccess {
  client: VykorClient
  libraryID: string
  signal: AbortSignal
}
// Credentials stay in memory and retain their original document lifetime.
// A persisted notification alone never authorizes a write after restart.
const sessionAccess = new Map<string, NotificationSessionAccess>()

export function initializeNotificationActions(
  client: () => Promise<VykorClient>,
  navigate: (sessionId: string, libraryID: string) => void
): void {
  getClient = client
  openSession = navigate
  if (process.platform === "win32") {
    Notification.handleActivation((details) => {
      void handleNotificationActivation(details)
    })
    for (const target of getDesktopPreferences().notificationTargets ?? []) {
      if (target.reply && !target.resolved) {
        target.kind = "open"
        showResult(target, "上次回复尚未确认，请打开原对话核对。")
      }
    }
  }
}

/** Undefined keeps ordinary notifications on their existing synchronous delivery path. */
export function notificationInteractionOptions(
  options: TrayNotificationOptions,
  body: string,
  access?: NotificationSessionAccess
): Promise<Electron.NotificationConstructorOptions> | undefined {
  if (process.platform !== "win32" || !getClient || !options.sessionId) return undefined
  const target: DesktopNotificationTarget = {
    id: randomBytes(8).toString("hex"),
    sessionId: options.sessionId,
    kind: "open",
    ...(options.libraryID ? { libraryID: options.libraryID } : {}),
    ...(options.permissionId ? { permissionId: options.permissionId } : {}),
  }
  return (async () => {
    if (!access || access.signal.aborted || access.libraryID !== target.libraryID) {
      saveTarget(target)
      return {
        id: target.id,
        toastXml: notificationXml(target, options.title, body, options.silent),
      }
    }
    await verifyAccess(target, access)
    target.kind = target.permissionId ? "open" : "reply"
    if (target.permissionId) {
      try {
        const request = (await pendingPermission(access, target))?.request
        const review = request?.payload.approvalReview
        if (
          request &&
          !(
            review &&
            typeof review === "object" &&
            "status" in review &&
            review.status === "reviewing"
          )
        ) {
          target.kind = request.toolName === "AskUser" ? "question" : "approval"
        }
      } catch {
        // Offline requests remain openable; approval requires the authoritative record.
      }
    } else if (options.eventStatus === "needs_input") {
      target.kind = "open"
      try {
        const goal = await access.client.session.goal(
          { sessionID: target.sessionId },
          { signal: access.signal }
        )
        if (!goal && !options.attentionId?.startsWith("goal:")) target.kind = "reply"
        else if (
          goal?.status === "waiting_user" &&
          goal.wait?.kind === "user" &&
          goal.objectiveVersion === goal.wait.objectiveVersion &&
          options.attentionId === `goal:${goal.id}:question:${goal.wait.questionId}`
        ) {
          target.kind = "goal"
          target.goalId = goal.id
          target.objectiveVersion = goal.objectiveVersion
          target.questionId = goal.wait.questionId
        }
      } catch {
        // A stale or unavailable goal cannot safely become an ordinary prompt.
      }
    }
    await verifyAccess(target, access)
    saveTarget(target)
    sessionAccess.set(target.id, access)
    return { id: target.id, toastXml: notificationXml(target, options.title, body, options.silent) }
  })()
}

function saveTarget(target: DesktopNotificationTarget): void {
  const targets = getDesktopPreferences().notificationTargets ?? []
  const next = [...targets.filter((item) => item.id !== target.id), target].slice(-1000)
  patchDesktopPreferences({
    notificationTargets: next,
  })
  const retained = new Set(next.map((item) => item.id))
  for (const [id, access] of sessionAccess)
    if (!retained.has(id) || access.signal.aborted) sessionAccess.delete(id)
}

async function verifyAccess(
  target: DesktopNotificationTarget,
  access: NotificationSessionAccess
): Promise<void> {
  access.signal.throwIfAborted()
  if (
    !target.libraryID ||
    (await access.client.session.library({ signal: access.signal })) !== target.libraryID
  )
    throw new Error("Notification library changed")
  access.signal.throwIfAborted()
}

async function pendingPermission(
  access: NotificationSessionAccess,
  target: DesktopNotificationTarget
) {
  const snapshot = await access.client.sessions.getState(target.sessionId, {
    signal: access.signal,
    partView: "summary",
  })
  const request = snapshot.permissions.find((item) =>
    item.id === target.permissionId && item.status === "pending" && item.sessionId === target.sessionId)
  const origin = request && desktopPermissionReplyTarget(request)
  if (request && origin && snapshot.runs.some((run) =>
    run.id === origin.runID && run.sessionId === origin.sessionID && run.status === "running"))
    return { request, origin }
}

export async function handleNotificationActivation(
  details: Electron.ActivationArguments
): Promise<void> {
  const args = new URLSearchParams(details.arguments)
  const id = args.get("tag")
  const target = (getDesktopPreferences().notificationTargets ?? []).find((item) => item.id === id)
  if (!target || !getClient) return
  const action = args.get("action")
  const actionIndex = details.actionIndex ?? (action === null ? -1 : Number(action))
  if (details.type === "click" || (details.type === "action" && actionIndex === 2)) {
    if (target.libraryID && await notificationLibraryAvailable(target.libraryID)) {
      openSession?.(target.sessionId, target.libraryID)
    }
    return
  }
  if (target.resolved || inFlight.has(target.id)) return
  if (details.type === "reply" && !["reply", "question", "goal"].includes(target.kind)) return
  if (details.type === "action" && (target.kind !== "approval" || ![0, 1].includes(actionIndex)))
    return
  if (details.type !== "reply" && details.type !== "action") return
  const text = details.reply ?? details.userInputs?.reply
  if (details.type === "reply" && (typeof text !== "string" || !text.trim())) return

  inFlight.add(target.id)
  try {
    const access = sessionAccess.get(target.id)
    if (!access) throw new Error("The original notification authorization is no longer available")
    access.signal.throwIfAborted()
    if (details.type === "reply") {
      if (target.reply && target.reply.text !== text) {
        showResult(target, "上一条回复尚未确认，请先用原文字核对，或打开原对话。")
        return
      }
      if (!target.reply) target.reply = { id: `ordinary-${randomUUID()}`, text: text! }
      // Persist before connecting so an offline reply is recoverable too.
      saveTarget(target)
    }
    await verifyAccess(target, access)
    const client = access.client
    const requestOptions = { signal: access.signal }
    const snapshot = await client.sessions.getState(target.sessionId, {
      ...requestOptions,
      partView: "summary",
    })
    if (snapshot.session.status === "archived") throw new Error("Session archived")
    if (details.type === "reply" && target.kind === "reply") {
      const reply = target.reply!
      const input = {
        sessionID: target.sessionId,
        inputID: reply.id,
        items: [{ type: "text" as const, text: reply.text }],
        attachments: [],
        delivery: "queue" as const,
      }
      if (!reply.recovery) {
        const prepared = await client.session.prepare(input, requestOptions)
        reply.recovery = prepared.recovery
        saveTarget(target)
      }
      const prepared = { ...input, recovery: reply.recovery }
      const result = await client.session.reconcilePrompt(prepared, requestOptions)
      if (result.status === "not_admitted") await client.session.prompt(prepared, requestOptions)
      else if (result.status !== "admitted")
        throw new Error("Notification reply is pending reconciliation")
    } else if (target.kind === "goal") {
      if (target.reply!.expectedRevision === undefined) {
        const goal = await client.session.goal({ sessionID: target.sessionId }, requestOptions)
        if (
          !goal ||
          goal.id !== target.goalId ||
          goal.objectiveVersion !== target.objectiveVersion ||
          goal.status !== "waiting_user" ||
          goal.wait?.kind !== "user" ||
          goal.wait.questionId !== target.questionId ||
          goal.wait.objectiveVersion !== target.objectiveVersion
        ) {
          target.resolved = true
          delete target.reply
          saveTarget(target)
          showResult(target, "该问题已处理或已过期，点击查看当前对话。")
          return
        }
        target.reply!.expectedRevision = goal.revision
        saveTarget(target)
      }
      // Retry the same accepted action before judging the goal's newer state.
      const result = await client.session.applyGoalAction(
        {
          sessionID: target.sessionId,
          goalID: target.goalId!,
          ...parseGoalActionInput({
            requestId: target.reply!.id,
            expectedRevision: target.reply!.expectedRevision,
            action: "resume",
            questionId: target.questionId,
            objectiveVersion: target.objectiveVersion,
            response: target.reply!.text,
          }),
        },
        requestOptions
      )
      if (
        result.id !== target.goalId ||
        result.objectiveVersion !== target.objectiveVersion ||
        (result.status !== "active" && result.queuedResume?.requestId !== target.reply!.id)
      )
        throw new Error("Goal answer was not accepted")
    } else {
      const pending = await pendingPermission(access, target)
      if (!pending || (target.kind === "approval" && pending.request.toolName === "AskUser")) {
        target.resolved = true
        delete target.reply
        saveTarget(target)
        showResult(target, "该请求已处理或已过期，点击查看当前对话。")
        return
      }
      const status = details.type === "reply" || actionIndex === 0 ? "approved" : "denied"
      const result = await client.session.replyPermission(
        {
          sessionID: target.sessionId,
          requestID: pending.request.id,
          runID: pending.origin.runID,
          status,
          decision: "once",
          ...(details.type === "reply" ? { answer: text } : {}),
        },
        requestOptions
      )
      if (result.status !== status) {
        target.resolved = true
        delete target.reply
        saveTarget(target)
        showResult(target, "该请求已过期，未执行授权。点击查看当前对话。")
        return
      }
    }
    target.resolved = true
    delete target.reply
    saveTarget(target)
    showResult(
      target,
      details.type === "reply"
        ? "回复已发送。"
        : actionIndex === 0
          ? "已允许本次操作。"
          : "已拒绝本次操作。"
    )
  } catch {
    if (!sessionAccess.has(target.id) || sessionAccess.get(target.id)?.signal.aborted)
      target.kind = "open"
    showResult(
      target,
      details.type === "reply"
        ? "回复结果尚未确认。请使用原文字核对，或打开原对话。"
        : "授权结果尚未确认，请打开原对话核对。"
    )
  } finally {
    inFlight.delete(target.id)
  }
}

export async function notificationLibraryAvailable(libraryID?: string): Promise<boolean> {
  if (!libraryID || !getClient) return false
  try {
    const client = await getClient()
    const library = await client.session.library()
    return library === libraryID && (await getClient()) === client
  } catch {
    return false
  }
}

function showResult(target: DesktopNotificationTarget, body: string): void {
  try {
    new Notification({
      id: target.id,
      title: "Vykor",
      body,
      silent: true,
      toastXml: notificationXml(target, "Vykor", body, true),
    }).show()
  } catch {
    console.warn("[tray] notification action result could not be displayed")
  }
}

function notificationXml(
  target: DesktopNotificationTarget,
  title: string,
  body: string,
  silent?: boolean
): string {
  const args = (type: string, action?: number): string =>
    escapeXml(`type=${type}&${action === undefined ? "" : `action=${action}&`}tag=${target.id}`)
  const reply = !target.resolved && ["reply", "question", "goal"].includes(target.kind)
  const approval = !target.resolved && target.kind === "approval"
  return (
    `<toast launch="${args("action", 2)}"><visual><binding template="ToastGeneric"><text>${escapeXml(title)}</text><text>${escapeXml(body)}</text></binding></visual>` +
    (reply
      ? `<actions><input id="reply" type="text" placeHolderContent="回复此对话"${target.reply ? ` defaultInput="${escapeXml(target.reply.text)}"` : ""}/><action content="回复" arguments="${args("reply")}" hint-inputId="reply" activationType="foreground"/></actions>`
      : approval
        ? `<actions><action content="允许本次" arguments="${args("action", 0)}" activationType="foreground"/><action content="拒绝" arguments="${args("action", 1)}" activationType="foreground"/></actions>`
        : "") +
    (silent ? '<audio silent="true"/>' : "") +
    "</toast>"
  )
}

function escapeXml(value: string): string {
  return value.replace(
    /[<>&"']/g,
    (character) =>
      ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[character]!
  )
}
