import type { DesktopPermissionMode } from "@shared/session-types"

const persistedActiveSessionKey = "vykor.desktop.active-session.v1"

const approvalKey = (libraryID: string) => "vykor.desktop.last-approval.v1:" + libraryID

export function readLastPermissionMode(libraryID?: string): DesktopPermissionMode | undefined {
  if (!libraryID) return undefined
  try {
    const mode = localStorage.getItem(approvalKey(libraryID))
    return mode === "ask" || mode === "auto_review" || mode === "full_access" ? mode : undefined
  } catch {
    return undefined
  }
}

export function writeLastPermissionMode(libraryID: string | undefined, mode: DesktopPermissionMode): void {
  if (!libraryID) return
  try {
    localStorage.setItem(approvalKey(libraryID), mode)
  } catch {
    // 本机存储不可用时，当前窗口仍沿用用户的选择。
  }
}

export function readPersistedActiveSessionId(): string | null {
  try {
    const value = localStorage.getItem(persistedActiveSessionKey)?.trim()
    return value || null
  } catch {
    return null
  }
}

export function writePersistedActiveSessionId(sessionId: string): void {
  try {
    localStorage.setItem(persistedActiveSessionKey, sessionId)
  } catch {
    // Session restore is a convenience feature; storage failures must not interrupt chat use.
  }
}

export function clearPersistedActiveSessionId(): void {
  try {
    localStorage.removeItem(persistedActiveSessionKey)
  } catch {
    // Session restore is a convenience feature; storage failures must not interrupt chat use.
  }
}
