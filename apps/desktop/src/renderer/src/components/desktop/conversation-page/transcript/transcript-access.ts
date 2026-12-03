import { createContext } from "react"
import type { SessionReadAccess } from "@renderer/stores/desktop-session/session-observation"

export const TranscriptAccess = createContext<SessionReadAccess | null | undefined>(undefined)
