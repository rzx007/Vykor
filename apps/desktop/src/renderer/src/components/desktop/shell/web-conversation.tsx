import { useEffect, useLayoutEffect, useRef, useState } from "react"
import {
  isHostPermissionRun,
  isOrdinaryPermissionRequest,
  type SessionWriteOperation,
} from "@vykor/protocol"
import type { AgentSessionViewTarget } from "@rzx/client"
import { Button } from "@renderer/components/ui/button"
import { useDesktopSessionStore } from "@renderer/stores/desktop-session"
import type { SidebarConnection } from "@renderer/stores/desktop-session/sidebar-query"
import {
  observeSession,
  type SessionReadAccess,
} from "@renderer/stores/desktop-session/session-observation"
import { desktopSessionRecord, desktopSessionView } from "@shared/session-view"
import type {
  DesktopSessionRecord,
  DesktopSessionView,
  DesktopSessionTask,
} from "@shared/session-types"
import { SessionFiles } from "../tools/files/session-files"
import { ConversationTranscript } from "../conversation-page/transcript/transcript"
import {
  ConversationScroller,
  ConversationScrollerProvider,
  ConversationScrollerViewport,
} from "../conversation-page/transcript/conversation-scroller"
import { copyConversationText } from "../conversation-page/shared/conversation-text-actions"
import { WebPromptComposer, type WebComposerMemory } from "./web-prompt-composer"
import {
  followUpFeedback,
  PendingPromptQueue,
  queuedPrompts,
} from "../conversation-page/transcript/pending-prompt-queue"
import { PermissionStack } from "../conversation-page/message/blocks/permission-stack"
import { sessionFileOpenPath } from "../layout/main-layout/utility-panel/file-open-request"
import { ImageViewerProvider } from "../image-viewer/image-viewer-provider"
import { ImageViewerPanel } from "../image-viewer/image-viewer-panel"
import {
  imageSourceKey,
  type AttachmentSource,
  type ImageGallery,
  type ImageSource,
} from "../image-viewer/image-source"
import { AttachmentDocumentPanel } from "../conversation-page/message/attachments/attachment-document-panel"
import { MainLayoutContext } from "../layout/main-layout/main-layout-context"
import { selectComposerDocumentText } from "@renderer/stores/desktop-session/composer-document"
import { WebSessionControls, type WebSessionEdit, type WebSessionRecovery } from "./web-session-controls"
import { SideChatSelectionActions } from "../tools/side-chat/side-chat-selection-actions"

export function WebConversation({
  connection,
  session,
  writeAccess,
  agent,
  sideChatParentId,
  memory,
  recovery,
  rootSignal,
  onOpenSideChat,
  onOpenAgent,
  onCreated,
  onDeleted,
}: {
  connection: SidebarConnection
  session: DesktopSessionRecord
  writeAccess?: Awaited<ReturnType<SidebarConnection["writeAccess"]>>
  agent?: AgentSessionViewTarget
  sideChatParentId?: string
  memory?: WebComposerMemory
  recovery?: string
  rootSignal?: AbortSignal
  onOpenSideChat?(session: DesktopSessionRecord, access: SessionReadAccess, quote?: string): void
  onOpenAgent?(
    task: DesktopSessionTask,
    parent: DesktopSessionRecord,
    access: SessionReadAccess
  ): void
  onCreated?(session: DesktopSessionRecord): void
  onDeleted?(ids: string[]): void
}): React.JSX.Element {
  const [preview, setPreview] = useState<{ source: ImageSource; gallery?: ImageGallery }>()
  const readImage = preview?.source.kind === "tool-read" ? preview.source : undefined
  useLayoutEffect(() => {
    if (!readImage) return
    const closeExpired = () => {
      if (!readImage.access.isCurrent(readImage))
        setPreview((current) => (current?.source === readImage ? undefined : current))
    }
    const unsubscribe = readImage.access.subscribe(closeExpired)
    closeExpired()
    return unsubscribe
  }, [readImage])
  const [documentPreview, setDocumentPreview] = useState<AttachmentSource>()
  const [view, setView] = useState<DesktopSessionView>()
  const [readAccess, setReadAccess] = useState<SessionReadAccess>()
  const [error, setError] = useState<string>()
  const [filesOpen, setFilesOpen] = useState(false)
  const [requestedPath, setRequestedPath] = useState<string>()
  const [controlError, setControlError] = useState<string>()
  const [replying, setReplying] = useState<string>()
  const [controlBusy, setControlBusy] = useState(false)
  const [editing, setEditing] = useState<WebSessionEdit>()
  const controlRecovery = useRef<WebSessionRecovery>({})
  const viewport = useRef<HTMLDivElement>(null)
  const activitySeq = useDesktopSessionStore(
    (state) => state.activity.sessions[session.id]?.activitySeq
  )
  useEffect(() => {
    const controller = new AbortController()
    const expired = () => {
      setView(undefined)
      setReadAccess(undefined)
      setError("原会话观察已失效，请从当前主聊天重新打开。")
    }
    rootSignal?.addEventListener("abort", expired, { once: true })
    if (rootSignal?.aborted) expired()
    void observeSession(
      connection,
      session.id,
      (update, access) => {
        setView(desktopSessionView(update, desktopSessionRecord(update.session)))
        setReadAccess(access)
        if (!access) {
          setControlBusy(false)
          setReplying(undefined)
          setControlError(undefined)
        }
      },
      (reason) => {
        setView(undefined)
        setReadAccess(undefined)
        setError(reason instanceof Error ? reason.message : String(reason))
      },
      rootSignal ? AbortSignal.any([controller.signal, rootSignal]) : controller.signal,
      agent,
      sideChatParentId
    )
    return () => {
      controller.abort()
      rootSignal?.removeEventListener("abort", expired)
    }
  }, [connection, session.id, agent?.parentSessionID, agent?.taskID, rootSignal, sideChatParentId])
  useEffect(() => {
    if (readAccess && !readAccess.signal.aborted)
      useDesktopSessionStore.getState().markActivitySessionRead(session.id)
  }, [activitySeq, readAccess, session.id])
  const selected = view?.session ?? session
  const pending = view?.permissions.filter((request) => request.status === "pending").length ?? 0
  const running =
    view?.runs.some((run) => run.status === "running" || run.status === "pending") ?? false
  const libraryID = readAccess && !readAccess.signal.aborted ? readAccess.libraryID : undefined
  const matchingAccess = libraryID && writeAccess?.libraryID === libraryID ? writeAccess : undefined
  const canSend =
    !agent &&
    selected.status !== "archived" &&
    selected.status !== "closing" &&
    matchingAccess?.operations.includes("prompt") === true
  const can = (operation: SessionWriteOperation) =>
    !agent && !!libraryID && matchingAccess?.operations.includes(operation) === true
  const activeRun = view?.runs.find((run) => run.status === "running")
  const ordinaryPermissions =
    view?.permissions.filter(
      (permission) =>
        permission.status === "pending" &&
        !isHostPermissionRun(activeRun) &&
        isOrdinaryPermissionRequest(permission) &&
        permission.runId === activeRun?.id
    ) ?? []
  const queue = queuedPrompts(view ?? null, {})
  async function control(
    action: (signal: AbortSignal) => Promise<unknown>,
    permissionId?: string
  ): Promise<void> {
    const signal = readAccess?.signal
    if (!signal || signal.aborted || controlBusy) return
    setControlBusy(true)
    setReplying(permissionId)
    setControlError(undefined)
    try {
      await action(signal)
    } catch (error) {
      if (!signal.aborted) setControlError(error instanceof Error ? error.message : String(error))
    } finally {
      if (!signal.aborted) {
        setControlBusy(false)
        setReplying(undefined)
      }
    }
  }
  return (
    <ImageViewerProvider
      onOpenImage={(source, gallery) => {
        setDocumentPreview(undefined)
        setPreview({ source, gallery })
      }}
    >
      <MainLayoutContext.Provider
        value={{
          conversationWorkspace: null,
          startNewConversation() {
            /* Navigation belongs to the Web shell. */
          },
          openSideChat(sourceId, quote) {
            if (sourceId === selected.id && readAccess && !readAccess.signal.aborted)
              onOpenSideChat?.(selected, readAccess, quote)
          },
          openFile(source) {
            if (typeof source !== "string") {
              setPreview(undefined)
              setDocumentPreview(source)
            }
          },
        }}
      >
        <section data-session-id={session.id} className="mt-5 flex min-h-0 flex-1 flex-col">
          <header className="shrink-0 border-b pb-2">
            <h2 className="text-lg font-medium">{selected.title || "未命名会话"}</h2>
            <p className="mt-1 text-sm break-all text-muted-foreground">{selected.cwd}</p>
            <div className="mt-2 flex flex-wrap items-center gap-3">
              {onOpenSideChat && can("create") && readAccess && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => onOpenSideChat(selected, readAccess)}
                >
                  侧边聊天
                </Button>
              )}
              {onOpenAgent &&
                readAccess &&
                view?.tasks
                  .filter((task) => task.type === "agent" && task.childSessionId)
                  .map((task) => (
                    <Button
                      key={task.id}
                      variant="outline"
                      size="sm"
                      onClick={() => onOpenAgent(task, selected, readAccess)}
                    >
                      查看 Agent · {task.description}
                    </Button>
                  ))}
              {!agent && (
                <Button
                  variant="outline"
                  size="sm"
                  aria-expanded={filesOpen}
                  onClick={() => setFilesOpen((open) => !open)}
                >
                  会话文件
                </Button>
              )}
              {activeRun && libraryID && can("interrupt") && (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={controlBusy}
                  onClick={() =>
                    void control(async (signal) => {
                      const result = await connection.interrupt(
                        { sessionID: session.id, recovery, expectedRunId: activeRun.id },
                        { signal }
                      )
                      if (!result.interrupted) throw new Error("当前运行已变化。")
                    })
                  }
                >
                  停止当前运行
                </Button>
              )}
              <p role="status" className="text-sm text-muted-foreground">
                {error ??
                  (view?.syncStatus === "reconnecting"
                    ? "正在重连…"
                    : view
                      ? canSend
                        ? "已连接会话"
                        : "只读会话"
                      : "正在读取会话…")}
                {pending > 0 && ` · ${pending} 项审批待处理`}
              </p>
            </div>
          </header>
          {!agent && view && readAccess && libraryID && (
            <WebSessionControls
              key={`controls:${libraryID}`}
              view={view}
              access={readAccess}
              can={can}
              recovery={memory ? (memory.controls ??= {}) : controlRecovery.current}
              ownerRecovery={recovery}
              editing={editing}
              clearEditing={(edit) => setEditing(current => current === edit ? undefined : current)}
              onCreated={onCreated}
              onDeleted={onDeleted}
            />
          )}
          {filesOpen && (
            <div className="mt-2 h-64 shrink-0 overflow-hidden rounded-md border">
              <SessionFiles sessionID={session.id} requestedPath={requestedPath} />
            </div>
          )}
          {view && (
            <div className="min-h-32 flex-1">
              <ConversationScrollerProvider>
                <ConversationScroller>
                  <ConversationScrollerViewport ref={viewport} className="px-4">
                    <ConversationTranscript
                      messages={view.messages}
                      inputs={view.inputs}
                      parts={view.parts}
                      ordinaryImageAccess={readAccess ?? null}
                      runs={view.runs}
                      tasks={view.tasks}
                      running={running}
                      pendingPermissionCount={pending}
                      onOpenAgents={
                        onOpenAgent && readAccess
                          ? (taskId) => {
                              const task = view.tasks.find(
                                (item) => item.id === taskId && item.childSessionId
                              )
                              if (task && !readAccess.signal.aborted)
                                onOpenAgent(task, selected, readAccess)
                            }
                          : undefined
                      }
                      canEditLastUserMessage={
                        can("prompt.edit") && !running && selected.status !== "archived"
                      }
                      onEditLastUserMessage={(sourceMessageId, document) => {
                        if (!libraryID || readAccess?.signal.aborted) return
                        const inputId = view.messages.find(message => message.id === sourceMessageId)?.inputId
                        const source = view.inputs.find(input => input.id === inputId)
                        setEditing({
                          kind: "edit",
                          libraryID,
                          input: {
                            sessionID: view.session.id,
                            id: crypto.randomUUID(),
                            sourceMessageId,
                            items: [
                              ...document.items.filter(item => item.type !== "text"),
                              { type: "text", text: selectComposerDocumentText(document) },
                            ],
                            attachments: [...(source?.attachments ?? [])]
                              .sort((a, b) => a.seq - b.seq)
                              .map(({ assetId, intent, displayName }) => ({ assetId, intent, displayName })),
                          },
                        })
                      }}
                      onCopyAssistantMessage={async (content) => {
                        await copyConversationText(content)
                      }}
                      onOpenFile={(path) => {
                        const relative = sessionFileOpenPath(path, selected.cwd)
                        if (relative) {
                          setRequestedPath(relative)
                          setFilesOpen(true)
                        }
                      }}
                      canOpenReview={false}
                      onOpenReview={() => {}}
                      onOpenTerminal={() => {}}
                    />
                  </ConversationScrollerViewport>
                </ConversationScroller>
              </ConversationScrollerProvider>
              {onOpenSideChat && can("create") && (
                <SideChatSelectionActions sourceId={selected.id} viewportRef={viewport} />
              )}
            </div>
          )}
          {(preview || documentPreview) && (
            <aside
              aria-label="附件预览"
              className="mt-3 flex h-96 shrink-0 flex-col overflow-hidden rounded-md border"
            >
              <Button
                variant="ghost"
                size="sm"
                className="self-end"
                onClick={() => {
                  setPreview(undefined)
                  setDocumentPreview(undefined)
                }}
              >
                关闭预览
              </Button>
              <div className="min-h-0 flex-1">
                {documentPreview ? (
                  <AttachmentDocumentPanel source={documentPreview} />
                ) : (
                  preview && (
                    <ImageViewerPanel
                      source={preview.source}
                      gallery={preview.gallery}
                      scopeId={`session:${session.id}`}
                      onNavigate={(direction) =>
                        setPreview((current) => {
                          if (!current?.gallery) return current
                          const index = current.gallery.sources.findIndex(
                            (source) => imageSourceKey(source) === imageSourceKey(current.source)
                          )
                          const source = current.gallery.sources[index + direction]
                          return source ? { ...current, source } : current
                        })
                      }
                    />
                  )
                )}
              </div>
            </aside>
          )}
          {libraryID && (
            <>
              {controlError && (
                <p role="alert" className="text-sm text-destructive">
                  {controlError}
                </p>
              )}
              <PendingPromptQueue
                prompts={queue}
                activeRunId={activeRun?.id}
                localSubmissions={followUpFeedback(view ?? null, [])}
                canPromote={can("prompt.promote") && !controlBusy}
                canCancel={can("prompt.cancel") && !controlBusy}
                onPromote={(inputID, queuedRunId) => {
                  if (!activeRun || !can("prompt.promote")) return
                  void control((signal) =>
                    connection.promoteQueuedPrompt(
                      {
                        sessionID: session.id,
                        recovery,
                        inputID,
                        queuedRunId,
                        expectedActiveRunId: activeRun.id,
                      },
                      { signal }
                    )
                  )
                }}
                onCancel={(inputID, queuedRunId) => {
                  if (can("prompt.cancel"))
                    void control((signal) =>
                      connection.cancelQueuedPrompt(
                        {
                          sessionID: session.id,
                          recovery,
                          inputID,
                          queuedRunId,
                        },
                        { signal }
                      )
                    )
                }}
              />
              {can("permission.reply") && (
                <PermissionStack
                  sessionId={session.id}
                  computerPermissionId={undefined}
                  permissions={ordinaryPermissions}
                  replies={replying ? { [replying]: { pending: true, error: null } } : {}}
                  onReply={(requestID, status, _decision, answer) => {
                    const permission = ordinaryPermissions.find((item) => item.id === requestID)
                    if (!permission?.runId) return
                    const runID = permission.runId
                    void control(
                      (signal) =>
                        connection.replyPermission(
                          {
                            sessionID: session.id,
                            recovery,
                            requestID,
                            runID,
                            status,
                            decision: "once",
                            answer,
                          },
                          { signal }
                        ),
                      requestID
                    )
                  }}
                />
              )}
            </>
          )}
          {!agent && view && libraryID && readAccess && (
            <WebPromptComposer
              key={`composer:${libraryID}`}
              libraryID={libraryID}
              connection={connection}
              viewSignal={readAccess.signal}
              sessionId={session.id}
              canSend={canSend}
              activeRunId={can("prompt.steer") ? activeRun?.id : undefined}
              memory={memory}
              recovery={recovery}
              parentSessionID={sideChatParentId}
              canRecover={can("prompt.reconcile")}
            />
          )}
        </section>
      </MainLayoutContext.Provider>
    </ImageViewerProvider>
  )
}
