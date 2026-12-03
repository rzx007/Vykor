import type {
  TerminalCreateRequest,
  TerminalEvent,
  TerminalSessionInfo,
} from "@vykor/protocol"

export type DesktopDetectedTerminalShell = { id: string; label: string }

export type DesktopTerminalCreateInput = TerminalCreateRequest
export type DesktopTerminalRecord = TerminalSessionInfo
export type DesktopTerminalEvent = TerminalEvent
