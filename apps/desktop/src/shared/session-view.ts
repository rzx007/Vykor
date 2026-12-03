import type { SessionRecord, SessionSubscriptionView } from "@rzx/client"
import type { DesktopSessionPart, DesktopSessionRecord, DesktopSessionView } from "./session-types"

export function desktopSessionRecord(session: SessionRecord, managedWorkspace = false): DesktopSessionRecord {
  const desktop = session.metadata.desktop as { workspaceMode?: string } | undefined
  return {
    ...session,
    workspaceMode: desktop?.workspaceMode === "outside_project" || managedWorkspace ? "outside_project" : "project",
  }
}

export function desktopSessionView(
  view: Omit<SessionSubscriptionView, "libraryID" | "event" | "session"> & { libraryID?: string },
  session: DesktopSessionRecord
): DesktopSessionView {
  return {
    ...(view.libraryID ? { libraryID: view.libraryID } : {}),
    session,
    cursor: view.cursor,
    syncStatus: view.status,
    inputs: view.inputs,
    messages: view.messages,
    parts: view.parts as DesktopSessionPart[],
    runs: view.runs,
    tasks: view.tasks,
    permissions: view.permissions,
  }
}
