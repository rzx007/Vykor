import { useEffect, useMemo, useState, useSyncExternalStore } from "react"
import {
  areDesktopAttachmentsSendable,
  type DesktopAttachmentDraft,
} from "@shared/attachment-types"
import type { SidebarConnection } from "@renderer/stores/desktop-session/sidebar-query"
import { createAttachmentUploads, releaseSubmittedAttachmentDrafts } from "@renderer/stores/desktop-session/attachment-upload"
import { ComposerAttachments } from "../conversation-page/composer/composer-attachments"

type WebDraftOwner = ReturnType<typeof createWebDraftOwner>
const webDrafts = new WeakMap<SidebarConnection, Map<string, WebDraftOwner>>()

function createWebDraftOwner() {
  const owner = {
    attachments: [] as DesktopAttachmentDraft[],
    initialized: false,
    changed: undefined as ((attachments: DesktopAttachmentDraft[]) => void) | undefined,
  }
  const listeners = new Set<() => void>()
  const replace = (attachments: DesktopAttachmentDraft[]) => {
    owner.initialized = true
    owner.attachments = attachments
    owner.changed?.(attachments)
    for (const listener of listeners) listener()
  }
  const uploads = createAttachmentUploads(
    (id) => owner.attachments.find((item) => item.draftId === id),
    (id, taskId, change) =>
      replace(
        owner.attachments.map((item) =>
          item.draftId === id && item.taskId === taskId ? change(item) : item
        )
      )
  )
  return {
    owner,
    replace,
    uploads,
    setChanged(changed: typeof owner.changed) {
      owner.changed = changed
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    snapshot: () => owner.attachments,
    restore(attachments: DesktopAttachmentDraft[]) {
      if (!owner.initialized) replace(attachments)
    },
  }
}

function webDraftOwner(connection: SidebarConnection, scope: string) {
  let scopes = webDrafts.get(connection)
  if (!scopes) {
    scopes = new Map()
    webDrafts.set(connection, scopes)
  }
  let draft = scopes.get(scope)
  if (!draft) {
    draft = createWebDraftOwner()
    scopes.set(scope, draft)
  }
  return draft
}

export function useWebAttachmentDraft(
  connection: SidebarConnection,
  scope: string,
  canUpload: boolean,
  changed?: (attachments: DesktopAttachmentDraft[]) => void
) {
  const draft = useMemo(() => webDraftOwner(connection, scope), [connection, scope])
  const { owner, uploads, replace } = draft
  const attachments = useSyncExternalStore(draft.subscribe, draft.snapshot, draft.snapshot)
  const [capabilityState, setCapabilities] = useState<{
    owner: typeof owner
    value: Awaited<ReturnType<SidebarConnection["capabilities"]>>
  }>()
  const capabilities = capabilityState?.owner === owner ? capabilityState.value : undefined
  const [errorState, setErrorState] = useState<{ owner: typeof owner; text: string }>()
  const error = errorState?.owner === owner ? errorState.text : ""
  const setError = (text: string) => setErrorState({ owner, text })
  useEffect(() => {
    draft.setChanged(changed)
  }, [draft, changed])
  useEffect(() => {
    const controller = new AbortController()
    if (connection.capabilities)
      void connection.capabilities({ signal: controller.signal }).then(
        (result) => {
          if (!controller.signal.aborted) setCapabilities({ owner, value: result })
        },
        () => {}
      )
    return () => {
      controller.abort()
    }
  }, [connection, owner, uploads])
  const enabled =
    canUpload &&
    !connection.signal.aborted &&
    Boolean(capabilities?.attachments) &&
    (capabilities?.features.ordinarySessionPrompt ?? 0) >= 3
  async function add(files: readonly File[]) {
    if (!enabled || !files.length) return
    const limits = capabilities?.attachments?.limits
    if (
      limits &&
      (owner.attachments.length + files.length > limits.maxFilesPerPrompt ||
        files.some((file) => file.size > limits.maxBytesPerFile) ||
        owner.attachments.reduce((sum, file) => sum + file.sizeBytes, 0) +
          files.reduce((sum, file) => sum + file.size, 0) >
          limits.maxBytesPerPrompt)
    ) {
      setError("附件超过当前聊天的数量或大小限制。")
      return
    }
    setError("")
    await Promise.all(
      files.map((file) =>
        uploads.add(connection, file, file.name || "粘贴图片", (draft) =>
          replace([...owner.attachments, draft])
        )
      )
    )
  }
  async function remove(id: string) {
    const draft = owner.attachments.find((item) => item.draftId === id)
    if (!draft) return
    replace(owner.attachments.filter((item) => item.draftId !== id))
    await uploads.discard(draft)
  }
  return {
    attachments,
    restore: draft.restore,
    error,
    enabled,
    add,
    current: () => owner.attachments,
    sendable: areDesktopAttachmentsSendable(attachments),
    clearSubmitted(ids: readonly string[]) {
      const before = owner.attachments
      const remaining = before.filter((item) => !ids.includes(item.draftId))
      replace(remaining)
      releaseSubmittedAttachmentDrafts(before, remaining)
    },
    input: (
      <input
        aria-label="添加附件"
        type="file"
        multiple
        disabled={!enabled}
        onChange={(event) => {
          const files = Array.from(event.target.files ?? [])
          event.target.value = ""
          void add(files)
        }}
      />
    ),
    cards: (
      <ComposerAttachments
        attachments={attachments}
        composerScope={scope}
        onRemove={(id) => void remove(id)}
        onCancel={(id) => {
          const draft = owner.attachments.find((item) => item.draftId === id)
          if (!draft) return
          replace(
            owner.attachments.map((item) =>
              item === draft ? { ...item, status: "cancelled" } : item
            )
          )
          void uploads.discard(draft)
        }}
        onRetry={(id) => void uploads.retry(id)}
      />
    ),
  }
}
