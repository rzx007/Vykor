import { useEffect, useRef, useState } from "react"
import type { OrdinarySessionCreateInput, OrdinarySessionModels } from "@rzx/client"
import { Button } from "@renderer/components/ui/button"
import { Textarea } from "@renderer/components/ui/textarea"
import { createOrdinarySession, SessionModelError } from "@renderer/stores/desktop-session/ordinary-creation"
import type { SidebarConnection } from "@renderer/stores/desktop-session/sidebar-query"
import { ordinarySessionCreationSchema } from "@shared/business-data-schema"
import type { DesktopProject, DesktopSessionRecord } from "@shared/session-types"
import { desktopSessionRecord } from "@shared/session-view"
import {
  clearWebSubmission,
  readWebComposer,
  saveWebDraft,
  saveWebSubmission,
  withWebRecoveryLock,
} from "@renderer/stores/desktop-session/web-composer-recovery"
import { submitOrdinaryPrompt } from "@renderer/stores/desktop-session/ordinary-prompt"
import type { PendingPromptSubmission } from "@renderer/stores/desktop-session/types"
import { useWebAttachmentDraft } from "./web-attachment-draft"

export function WebSessionCreation({
  connection,
  access,
  projects,
  onCreated,
  getNavigationRevision = () => 0,
}: {
  connection: SidebarConnection
  access: Awaited<ReturnType<SidebarConnection["writeAccess"]>> & { libraryID: string }
  projects: DesktopProject[]
  getNavigationRevision?(): number
  onCreated(session: DesktopSessionRecord, navigationRevision: number): void
}): React.JSX.Element {
  const [projectId, setProjectId] = useState(projects[0]?.id ?? "")
  const [location, setLocation] = useState<OrdinarySessionCreateInput["location"]>("current")
  const [modelIndex, setModelIndex] = useState("")
  const [models, setModels] = useState<OrdinarySessionModels>()
  const [status, setStatus] = useState("")
  const [busy, setBusy] = useState(false)
  const [text, setText] = useState("")
  const textRef = useRef("")
  const creating = useRef(false)
  const libraryID = access.libraryID
  const prefix = "vykor.web.creation.v1:" + encodeURIComponent(libraryID) + ":"
  const canCreate = access.operations.includes("create")
  const canRecover = access.operations.includes("create.reconcile")
  const attachmentDraft = useWebAttachmentDraft(
    connection,
    "new-conversation",
    canCreate,
    (attachments) => {
      try {
        saveWebDraft(
          libraryID,
          "new-conversation",
          readWebComposer(libraryID, "new-conversation").text,
          attachments
        )
      } catch {
        setStatus("无法保存本机草稿。")
      }
    }
  )
  const restoreAttachments = attachmentDraft.restore
  useEffect(() => {
    try {
      const saved = readWebComposer(libraryID, "new-conversation")
      textRef.current = saved.text
      // 切换会话库时恢复对应的本机草稿。
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setText(saved.text)
      restoreAttachments(saved.attachments)
    } catch {
      setStatus("无法读取本机草稿。")
    }
  }, [libraryID, restoreAttachments])
  function readPending(): OrdinarySessionCreateInput[] {
    const recovered: OrdinarySessionCreateInput[] = []
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith(prefix)) continue
      const result = ordinarySessionCreationSchema.safeParse(JSON.parse(localStorage.getItem(key)!))
      if (result.success && key === prefix + result.data.sessionID) recovered.push(result.data)
    }
    return recovered
  }
  const catalogProjectId = access.outsideProject ? undefined : projects[0]?.id
  useEffect(() => {
    if (!canCreate || (!catalogProjectId && !access.outsideProject)) return
    const controller = new AbortController()
    void connection
      .models({ projectId: catalogProjectId }, { signal: controller.signal })
      .then(
        (result) => {
          if (!controller.signal.aborted) setModels(result)
        },
        (error) => {
          if (!controller.signal.aborted)
            setStatus(error instanceof Error ? error.message : String(error))
        }
      )
    return () => controller.abort()
  }, [connection, catalogProjectId, canCreate, access.outsideProject])

  async function create(): Promise<void> {
    if (creating.current) return
    creating.current = true
    setBusy(true)
    setStatus("")
    const ownerRevision = getNavigationRevision()
    let pendingId: string | undefined
    try {
      const model = modelIndex ? models?.models[Number(modelIndex)] : undefined
      const modelId = model?.id ?? models?.model
      const provider = model?.provider ?? models?.provider
      const workspace = projectId ? location : "current"
      const attachments = attachmentDraft.current()
      const previousRequest = () => readPending().find(input => {
        if (input.projectId !== (projectId || undefined) || input.location !== workspace) return false
        // 旧版选择默认模型时没有保存型号，恢复时仍要复用原请求。
        const implicitDefault = !modelIndex && !input.model && !input.provider
        if (!implicitDefault && (input.model !== modelId || input.provider !== provider)) return false
        const first = readWebComposer(libraryID, input.sessionID).pending[0]
        return (first?.content ?? "") === text && (first?.attachments.length ?? 0) === attachments.length &&
          attachments.every((file, index) => file.assetId === first?.attachments[index]?.assetId)
      })
      const reserve = async () => {
        if (connection.signal.aborted) throw connection.signal.reason
        const previous = previousRequest()
        if (previous) return { input: previous, retry: true }
        if (!navigator.locks) throw new Error("当前浏览器无法安全协调多页发送，请使用新版浏览器。")
        const input: OrdinarySessionCreateInput = await connection.prepare({
          sessionID: "ordinary-" + globalThis.crypto.randomUUID(),
          location: workspace,
          projectId: projectId || undefined,
          model: modelId,
          provider,
        })
        const first: (PendingPromptSubmission & { libraryID: string }) | undefined =
          text.trim() || attachments.length
            ? {
                libraryID,
                recovery: input.recovery,
                sessionId: input.sessionID,
                id: "ordinary-" + crypto.randomUUID(),
                content: text,
                items: text ? [{ type: "text", text }] : [],
                attachments: attachments.map((item) => ({
                  assetId: item.assetId!,
                  intent: "auto",
                  displayName: item.displayName,
                  mediaType: item.mediaType ?? item.declaredMediaType,
                  sizeBytes: item.sizeBytes,
                })),
                draftAttachmentIds: attachments.map((item) => item.draftId),
                createdAt: Date.now(),
                phase: "submitting",
                placement: "transcript",
              }
            : undefined
        if (first && !saveWebSubmission(first))
          throw new Error("无法保存首条消息，本次未创建。")
        try {
          saveWebDraft(libraryID, input.sessionID, text, attachments)
          localStorage.setItem(prefix + input.sessionID, JSON.stringify(input))
        } catch {
          if (first) clearWebSubmission(libraryID, input.sessionID, first.id)
          throw new Error("无法保存草稿，请检查本机存储空间。")
        }
        return { input, retry: false }
      }
      // 不支持跨页锁时，只允许恢复已有请求。
      const { input, retry } = navigator.locks ? await withWebRecoveryLock(prefix, reserve) : await reserve()
      if (connection.signal.aborted) return
      pendingId = input.sessionID
      const storageKey = prefix + input.sessionID
      if (retry && !canRecover) throw new Error("请恢复原连接后重试。")
      const result = await createOrdinarySession(connection, input, {
        retry,
        save: () => {
          try {
            localStorage.setItem(storageKey, JSON.stringify(input))
          } catch {
            return false
          }
          return true
        },
      })
      if (connection.signal.aborted) return
      const first = readWebComposer(libraryID, input.sessionID).pending[0]
      if (first) {
        const receipt = await submitOrdinaryPrompt(connection, first, {
          retry,
          signal: connection.signal,
          save: () => saveWebSubmission({ ...first, libraryID }),
        })
        if (connection.signal.aborted) return
        clearWebSubmission(libraryID, input.sessionID, receipt.inputID)
        attachmentDraft.clearSubmitted(first.draftAttachmentIds ?? [])
        if (textRef.current === first.content) {
          textRef.current = ""
          setText("")
        }
        saveWebDraft(libraryID, "new-conversation", textRef.current, attachmentDraft.current())
        saveWebDraft(libraryID, input.sessionID, "", [])
      }
      localStorage.removeItem(storageKey)
      onCreated(desktopSessionRecord(result.session), ownerRevision)
      setStatus("")
    } catch (error) {
      if (error instanceof SessionModelError && pendingId && !connection.signal.aborted) {
        localStorage.removeItem(prefix + pendingId)
        for (const item of readWebComposer(libraryID, pendingId).pending) clearWebSubmission(libraryID, pendingId, item.id)
        saveWebDraft(libraryID, pendingId, "", [])
      }
      if (!connection.signal.aborted)
        setStatus(error instanceof Error ? error.message : String(error))
    } finally {
      creating.current = false
      if (!connection.signal.aborted) setBusy(false)
    }
  }

  return (
    <details className="mt-3">
      <summary className="cursor-pointer px-2 py-1 text-sm">新建会话</summary>
      <form
        className="grid gap-2 p-2 text-sm"
        onDrop={(event) => {
          if (event.dataTransfer.files.length) {
            event.preventDefault()
            void attachmentDraft.add(Array.from(event.dataTransfer.files))
          }
        }}
        onDragOver={(event) => {
          if (event.dataTransfer.types.includes("Files")) event.preventDefault()
        }}
        onSubmit={(event) => {
          event.preventDefault()
          if (busy || !canCreate || !attachmentDraft.sendable) return
          void create()
        }}
      >
        <label className="grid gap-1">
          项目
          <select
            value={projectId}
            className="rounded border bg-background p-1"
            onChange={(event) => setProjectId(event.target.value)}
          >
            {access.outsideProject && <option value="">受管项目外工作区</option>}
            {projects.map((project) => (
              <option key={project.id} value={project.id}>
                {project.name}
              </option>
            ))}
          </select>
        </label>
        {projectId && (
          <label className="grid gap-1">
            工作位置
            <select
              value={location}
              className="rounded border bg-background p-1"
              onChange={(event) =>
                setLocation(event.target.value === "worktree" ? "worktree" : "current")
              }
            >
              <option value="current">项目目录</option>
              <option value="worktree">独立 Git 工作目录</option>
            </select>
          </label>
        )}
        <label className="grid gap-1">
          模型
          <select
            value={modelIndex}
            className="rounded border bg-background p-1"
            onChange={(event) => setModelIndex(event.target.value)}
          >
            <option value="">默认{models?.model ? ` · ${models.model}` : ""}</option>
            {models?.models.map((model, index) => (
              <option key={index} value={index}>
                {model.label} · {model.provider}
              </option>
            ))}
          </select>
        </label>
        {attachmentDraft.cards}
        {attachmentDraft.input}
        <Textarea
          aria-label="首条消息"
          value={text}
          onChange={(event) => {
            const value = event.target.value
            textRef.current = value
            setText(value)
            try {
              saveWebDraft(libraryID, "new-conversation", value, attachmentDraft.current())
            } catch {
              setStatus("无法保存本机草稿。")
            }
          }}
          onPaste={(event) => {
            if (event.clipboardData.files.length) {
              event.preventDefault()
              void attachmentDraft.add(Array.from(event.clipboardData.files))
            }
          }}
        />
        <Button
          type="submit"
          size="sm"
          disabled={
            busy || !canCreate || !attachmentDraft.sendable || !(modelIndex || models?.model)
          }
        >
          创建
        </Button>
        {(attachmentDraft.error || status) && (
          <p role="status">{attachmentDraft.error || status}</p>
        )}
      </form>
    </details>
  )
}
