import "@xterm/xterm/css/xterm.css"

import { FitAddon } from "@xterm/addon-fit"
import { WebLinksAddon } from "@xterm/addon-web-links"
import { Terminal as XTermTerminal } from "@xterm/xterm"
import {
  Folder,
  Plus,
  SquareTerminal,
} from "lucide-react"
import type * as React from "react"
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"

import { cn } from "@renderer/lib/utils"
import { Button } from "@renderer/components/ui/button"
import { AlertDialog, AlertDialogContent, AlertDialogDescription, AlertDialogHeader, AlertDialogTitle, AlertDialogFooter, AlertDialogAction, AlertDialogCancel } from "@renderer/components/ui/alert-dialog"
import { DEFAULT_TERMINAL_SETTINGS, type TerminalSettings } from "@shared/terminal-settings-types"
import { terminalDisplayOptions, pasteTerminalText } from "./terminal-preferences"
import {
  selectActiveWorkspaceProject,
  selectActiveSessionRecord,
  useDesktopSessionStore,
} from "@renderer/stores/desktop-session"
import type {
  DesktopTerminalEvent,
  DesktopTerminalRecord,
} from "@shared/terminal-types"
import type { DesktopAgentEnvironment } from "@shared/settings-types"
import { useTerminalAccess } from "./terminal-access"

import { openTerminalWebLink } from "./open-terminal-web-link"
import { userTerminalCreateInput } from "./user-terminal-create-input"
import { getXtermTheme } from "./xterm-theme"
import { resolveTerminalCreateTarget } from "./terminal-runtime-model"
import { TerminalContextMenu, type TerminalContextMenuState } from "./terminal-context-menu"
import { clampContextMenuPosition, nextTerminalName, recordBelongsToSession, terminalStatusLabel, terminalErrorMessage as errorMessage, toTabInfo, type TerminalSessionTabInfo } from "./terminal-display"

export type { TerminalSessionTabInfo } from "./terminal-display"

type TerminalDataEvent = Extract<DesktopTerminalEvent, { type: "data" }>

type PendingAttach = {
  terminalId: string
  events: TerminalDataEvent[]
}

export type TerminalPanelCommand =
  | {
      id: number
      type: "ensure" | "create"
    }
  | {
      id: number
      type: "close"
      terminalIds: string[]
    }

export function TerminalTool({
  active,
  activeTerminalId: selectedTerminalId,
  openRequest,
  command,
  onSessionUpsert,
  onSessionRemove,
  onSessionsHydrate,
  onActiveTerminalChange,
  onCommandSettled,
  onOpenRequestSettled,
}: {
  active: boolean
  activeTerminalId: string | null
  openRequest: { id: number; terminalId: string } | null
  command: TerminalPanelCommand | null
  onSessionUpsert: (session: TerminalSessionTabInfo, activate: boolean) => void
  onSessionRemove: (terminalId: string) => void
  onSessionsHydrate: (sessions: TerminalSessionTabInfo[]) => void
  onActiveTerminalChange: (terminalId: string | null) => void
  onCommandSettled: (commandId: number) => void
  onOpenRequestSettled?: (requestId: number) => void
}): React.JSX.Element {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const daemonTerminal = useTerminalAccess()
  const daemonTerminalRef = useRef(daemonTerminal)
  const [streamRevision, setStreamRevision] = useState(0)
  const claimedCommandRef = useRef<number | undefined>(undefined)
  daemonTerminalRef.current = daemonTerminal
  const terminalRef = useRef<XTermTerminal | null>(null)
  const fitAddonRef = useRef<FitAddon | null>(null)
  const activeTerminalIdRef = useRef<string | null>(null)
  const activeRecordRef = useRef<DesktopTerminalRecord | null>(null)
  const recordsRef = useRef<DesktopTerminalRecord[]>([])
  const selectedProjectIdRef = useRef<string | null>(null)
  const pendingAttachRef = useRef<PendingAttach | null>(null)
  const renderedSequenceRef = useRef(new Map<string, number>())
  const closedTerminalIdsRef = useRef(new Set<string>())
  const attachGenerationRef = useRef(0)
  const creatingRef = useRef(false)
  const resizeFrameRef = useRef<number | null>(null)
  const lastSizeRef = useRef({ cols: 0, rows: 0 })
  const contextMenuRef = useRef<HTMLDivElement | null>(null)
  const onSessionUpsertRef = useRef(onSessionUpsert)
  const onSessionRemoveRef = useRef(onSessionRemove)
  const onSessionsHydrateRef = useRef(onSessionsHydrate)
  const onActiveTerminalChangeRef = useRef(onActiveTerminalChange)
  const onCommandSettledRef = useRef(onCommandSettled)
  const onOpenRequestSettledRef = useRef(onOpenRequestSettled)

  onSessionUpsertRef.current = onSessionUpsert
  onSessionRemoveRef.current = onSessionRemove
  onSessionsHydrateRef.current = onSessionsHydrate
  onActiveTerminalChangeRef.current = onActiveTerminalChange
  onCommandSettledRef.current = onCommandSettled
  onOpenRequestSettledRef.current = onOpenRequestSettled

  const selectedProject = useDesktopSessionStore(selectActiveWorkspaceProject)
  const activeSession = useDesktopSessionStore(selectActiveSessionRecord)
  const rebindProject = useDesktopSessionStore((state) => state.rebindProject)
  const [records, setRecords] = useState<DesktopTerminalRecord[]>([])
  const [activeTerminalId, setActiveTerminalId] = useState<string | null>(null)
  const [terminalReady, setTerminalReady] = useState(false)
  const [creating, setCreating] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [contextMenu, setContextMenu] = useState<TerminalContextMenuState | null>(null)
  const [agentEnvironment, setAgentEnvironment] = useState<DesktopAgentEnvironment>("native")
  const [terminalSettings, setTerminalSettings] = useState<TerminalSettings>(DEFAULT_TERMINAL_SETTINGS)
  const terminalSettingsRef = useRef(terminalSettings)
  const [pasteConfirmation, setPasteConfirmation] = useState<{ lines: number; preview: string } | null>(null)
  const pasteResolverRef = useRef<((confirmed: boolean) => void) | null>(null)
  terminalSettingsRef.current = terminalSettings

  const settlePaste = useCallback((confirmed: boolean) => {
    const resolve = pasteResolverRef.current
    pasteResolverRef.current = null
    setPasteConfirmation(null)
    resolve?.(confirmed)
  }, [])

  const pasteText = useCallback(async (text: string) => {
    const record = activeRecordRef.current
    if (record?.status !== "running" || pasteResolverRef.current) return
    await pasteTerminalText(text, terminalSettingsRef.current.confirmMultilinePaste,
      (preview) => new Promise<boolean>((resolve) => {
        pasteResolverRef.current = resolve
        setPasteConfirmation(preview)
      }),
      (value) => {
        if (activeRecordRef.current?.id === record.id && activeRecordRef.current.status === "running") terminalRef.current?.paste(value)
      })
    terminalRef.current?.focus()
  }, [])

  useEffect(() => {
    let cancelled = false
    void window.desktop.terminalSettings.snapshot().then((snapshot) => {
      if (!cancelled) setTerminalSettings(snapshot.settings)
    }).catch((caught) => { if (!cancelled) setError(errorMessage(caught)) })
    const unsubscribe = window.desktop.terminalSettings.onChanged((snapshot) => setTerminalSettings(snapshot.settings))
    return () => { cancelled = true; unsubscribe(); pasteResolverRef.current?.(false); pasteResolverRef.current = null }
  }, [])

  useEffect(() => {
    const terminal = terminalRef.current
    if (!terminal) return
    const update = () => {
      terminal.options.theme = getXtermTheme()
      Object.assign(terminal.options, terminalDisplayOptions(terminalSettings,
        getComputedStyle(document.documentElement).getPropertyValue("--font-mono").trim() || "monospace",
        document.documentElement.dataset.reducedMotion === "true"))
      fitAndResize()
    }
    update()
    const observer = new MutationObserver(update)
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["style", "data-reduced-motion"] })
    return () => observer.disconnect()
  }, [terminalSettings, terminalReady])

  const visibleRecords = useCallback(
    (nextRecords: DesktopTerminalRecord[]): DesktopTerminalRecord[] =>
      nextRecords.filter((record) => !closedTerminalIdsRef.current.has(record.id)),
    []
  )

  const activeRecord = useMemo(
    () =>
      records.find(
        (record) => record.id === activeTerminalId && recordBelongsToSession(record, activeSession ?? { id: "", projectId: selectedProject?.id })
      ) ?? null,
    [activeSession, activeTerminalId, records, selectedProject?.id]
  )

  useEffect(() => {
    recordsRef.current = records
  }, [records])

  useEffect(() => {
    selectedProjectIdRef.current = activeSession?.id ?? selectedProject?.id ?? null
  }, [activeSession?.id, selectedProject?.id])

  useEffect(() => {
    if (!daemonTerminal) return
    let cancelled = false
    void daemonTerminal.environment().then((snapshot) => {
      if (!cancelled && !daemonTerminal.signal.aborted) setAgentEnvironment(snapshot.activeDefault.kind)
    }).catch((caught) => {
      if (!cancelled && !daemonTerminal.signal.aborted) setError(errorMessage(caught))
    })
    return () => { cancelled = true }
  }, [daemonTerminal])

  useEffect(() => {
    activeTerminalIdRef.current = activeTerminalId
    activeRecordRef.current = activeRecord
  }, [activeRecord, activeTerminalId])

  const fitAndResize = useCallback(() => {
    const terminal = terminalRef.current
    const fitAddon = fitAddonRef.current
    if (!terminal || !fitAddon) return

    try {
      fitAddon.fit()
      const nextSize = { cols: terminal.cols, rows: terminal.rows }
      const previous = lastSizeRef.current
      if (nextSize.cols === previous.cols && nextSize.rows === previous.rows) return
      lastSizeRef.current = nextSize

      const record = activeRecordRef.current
      const api = daemonTerminalRef.current
      if (record?.status === "running" && api) {
        void api.resize({ terminalId: record.id, ...nextSize }).catch(caught => {
          if (!api.signal.aborted) setError(errorMessage(caught))
        })
      }
    } catch {
      // xterm can throw while its container is display:none during panel transitions.
    }
  }, [])

  useEffect(() => {
    const container = containerRef.current
    if (!container) return

    const terminal = new XTermTerminal({
      allowProposedApi: false,
      convertEol: true,
      ...terminalDisplayOptions(terminalSettingsRef.current,
        getComputedStyle(document.documentElement).getPropertyValue("--font-mono").trim() || "monospace",
        document.documentElement.dataset.reducedMotion === "true"),
      fontWeight: 400,
      fontWeightBold: 600,
      lineHeight: 1.22,
      minimumContrastRatio: 4.5,
      theme: getXtermTheme(),
      windowsMode: window.navigator.userAgent.includes("Windows"),
    })
    const fitAddon = new FitAddon()
    terminal.loadAddon(fitAddon)
    terminal.loadAddon(new WebLinksAddon((_event, uri) => openTerminalWebLink(uri)))
    terminal.open(container)
    const handlePaste = (event: ClipboardEvent) => {
      event.preventDefault()
      event.stopImmediatePropagation()
      void pasteText(event.clipboardData?.getData("text/plain") ?? "")
    }
    container.addEventListener("paste", handlePaste, true)
    terminal.onData((data) => {
      const record = activeRecordRef.current
      const api = daemonTerminalRef.current
      if (record?.status === "running" && api) {
        void api.write({ terminalId: record.id, data }).catch((caught) => {
          if (!api.signal.aborted) setError(errorMessage(caught))
        })
      }
    })

    terminalRef.current = terminal
    fitAddonRef.current = fitAddon
    setTerminalReady(true)
    fitAndResize()

    const observer = new ResizeObserver(() => {
      if (resizeFrameRef.current) window.cancelAnimationFrame(resizeFrameRef.current)
      resizeFrameRef.current = window.requestAnimationFrame(fitAndResize)
    })
    observer.observe(container)

    const themeObserver = new MutationObserver(() => {
      terminal.options.theme = getXtermTheme()
    })
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class"],
    })

    return () => {
      observer.disconnect()
      container.removeEventListener("paste", handlePaste, true)
      themeObserver.disconnect()
      if (resizeFrameRef.current) window.cancelAnimationFrame(resizeFrameRef.current)
      resizeFrameRef.current = null
      attachGenerationRef.current += 1
      pendingAttachRef.current = null
      setTerminalReady(false)
      terminal.dispose()
      terminalRef.current = null
      fitAddonRef.current = null
    }
  }, [fitAndResize, pasteText])

  const createTerminal = useCallback(
    async (
      preferredName?: string,
      knownRecords?: DesktopTerminalRecord[]
    ): Promise<void> => {
      const project = selectedProject
      const terminal = terminalRef.current
      if (!project?.available || !terminal || !daemonTerminal || creatingRef.current) return

      creatingRef.current = true
      setCreating(true)
      setError(null)
      fitAndResize()

      const currentRecords = knownRecords ?? recordsRef.current
      const target = activeSession ? resolveTerminalCreateTarget({ session: activeSession }) : { runtime: "environment" as const, scope: { kind: "project" as const, projectId: project.id } }
      const name = preferredName ?? (activeSession ? nextTerminalName(currentRecords, activeSession.id) : "Terminal")

      try {
        const nextRecord = await daemonTerminal.create(
          userTerminalCreateInput({
            ...target,
            name,
            cols: terminal.cols || 80,
            rows: terminal.rows || 24,
          })
        )
        if (daemonTerminal.signal.aborted) return
        setRecords((current) => [
          ...current.filter((record) => record.id !== nextRecord.id),
          nextRecord,
        ])
        if (selectedProjectIdRef.current === (activeSession?.id ?? project.id)) {
          setActiveTerminalId(nextRecord.id)
          onSessionUpsertRef.current(toTabInfo(nextRecord), true)
          onActiveTerminalChangeRef.current(nextRecord.id)
        }
      } catch (caught) {
        if (!daemonTerminal.signal.aborted) setError(errorMessage(caught))
      } finally {
        creatingRef.current = false
        setCreating(false)
      }
    },
    [activeSession, daemonTerminal, fitAndResize, selectedProject]
  )

  useLayoutEffect(() => {
    attachGenerationRef.current += 1
    activeRecordRef.current = null
    recordsRef.current = []
    pendingAttachRef.current = null
    terminalRef.current?.reset()
    renderedSequenceRef.current.clear()
    closedTerminalIdsRef.current.clear()
    setRecords([])
  }, [daemonTerminal])

  useEffect(() => {
    if (!selectedTerminalId) return
    setActiveTerminalId(selectedTerminalId)
  }, [selectedTerminalId])

  useEffect(() => {
    if (!daemonTerminal || !terminalReady || !active) return
    if (!selectedProject?.available) return

    let cancelled = false
    void daemonTerminal
      .list()
      .then((nextRecords) => {
        if (cancelled || daemonTerminal.signal.aborted) return
        setRecords(visibleRecords(nextRecords))
      })
      .catch((caught) => {
        if (!cancelled && !daemonTerminal.signal.aborted) setError(errorMessage(caught))
      })

    return () => {
      cancelled = true
    }
  }, [active, activeSession, daemonTerminal, selectedProject?.available, selectedProject?.id, streamRevision, terminalReady, visibleRecords])

  useEffect(() => {
    if (!daemonTerminal || !openRequest || !terminalReady) return
    let cancelled = false
    void daemonTerminal
      .list()
      .then((nextRecords) => {
        if (cancelled || daemonTerminal.signal.aborted) return
        const requested = nextRecords.find((record) => record.id === openRequest.terminalId)
        if (!requested) throw new Error("Terminal is no longer available.")
        closedTerminalIdsRef.current.delete(requested.id)
        setRecords(visibleRecords(nextRecords))
        setActiveTerminalId(requested.id)
        onSessionUpsertRef.current(toTabInfo(requested), true)
        onActiveTerminalChangeRef.current(requested.id)
      })
      .catch((caught) => {
        if (!cancelled && !daemonTerminal.signal.aborted) setError(errorMessage(caught))
      })
      .finally(() => {
        if (!cancelled) onOpenRequestSettledRef.current?.(openRequest.id)
      })
    return () => {
      cancelled = true
    }
  }, [daemonTerminal, openRequest, terminalReady, visibleRecords])

  useEffect(() => {
    if (!daemonTerminal || !terminalReady) return
    const terminal = terminalRef.current
    if (!terminal) return

    const generation = ++attachGenerationRef.current
    pendingAttachRef.current = null
    terminal.reset()

    if (!activeTerminalId) return

    const pending: PendingAttach = { terminalId: activeTerminalId, events: [] }
    pendingAttachRef.current = pending

    void daemonTerminal
      .read({ terminalId: activeTerminalId })
      .then((snapshot) => {
        if (generation !== attachGenerationRef.current || daemonTerminal.signal.aborted) return
        terminal.reset()
        if (snapshot.truncated) {
          terminal.writeln("\x1b[2m[Earlier terminal output was trimmed]\x1b[0m")
        }
        terminal.write(snapshot.data)
        let renderedSequence = snapshot.sequence
        for (const event of pending.events) {
          if (event.sequence <= renderedSequence) continue
          terminal.write(event.data)
          renderedSequence = event.sequence
        }
        renderedSequenceRef.current.set(activeTerminalId, renderedSequence)
        pendingAttachRef.current = null
        fitAndResize()
        if (active) terminal.focus()
      })
      .catch((caught) => {
        if (generation !== attachGenerationRef.current || daemonTerminal.signal.aborted) return
        pendingAttachRef.current = null
        const message = errorMessage(caught)
        setError(message)
        terminal.writeln(`\r\nTerminal attach failed: ${message}`)
      })
  }, [active, activeTerminalId, daemonTerminal, fitAndResize, streamRevision, terminalReady])

  useEffect(() => {
    if (!daemonTerminal || !terminalReady) return
    return daemonTerminal.onEvents({
      connected: () => setStreamRevision(revision => revision + 1),
      failed: caught => setError(errorMessage(caught)),
      event: (event) => {
        if (event.type === "data") {
          if (event.terminalId !== activeTerminalIdRef.current) return
          const renderedSequence = renderedSequenceRef.current.get(event.terminalId) ?? 0
          if (event.sequence <= renderedSequence) return
          const pending = pendingAttachRef.current
          if (pending?.terminalId === event.terminalId) {
            pending.events.push(event)
          } else {
            terminalRef.current?.write(event.data)
            renderedSequenceRef.current.set(event.terminalId, event.sequence)
          }
          return
        }

        if (event.type === "exit") {
          setRecords((current) =>
            current.map((record) =>
              record.id === event.terminalId
                ? {
                    ...record,
                    status:
                      record.status === "stopping" || record.status === "killed"
                        ? "killed"
                        : event.exitCode === 0
                          ? "completed"
                          : "failed",
                    exitedAt: new Date().toISOString(),
                    exitCode: event.exitCode,
                  }
                : record
            )
          )
          if (event.terminalId === activeTerminalIdRef.current) {
            terminalRef.current?.writeln(
              `\r\n\x1b[2m[Process exited with code ${event.exitCode ?? "unknown"}]\x1b[0m`
            )
          }
          return
        }

        if (event.type === "status") {
          setRecords((current) =>
            current.map((record) =>
              record.id === event.terminalId ? { ...record, status: event.status } : record
            )
          )
          return
        }

        if (event.type === "error" && event.terminalId === activeTerminalIdRef.current) {
          setError(event.message)
          terminalRef.current?.writeln(`\r\n${event.message}`)
        }
      },
    })
  }, [daemonTerminal, terminalReady])

  useEffect(() => {
    if (!active) return
    fitAndResize()
    terminalRef.current?.focus()
  }, [active, fitAndResize])

  useEffect(() => {
    if (!contextMenu) return

    const handlePointerDown = (event: PointerEvent): void => {
      const menu = contextMenuRef.current
      if (menu?.contains(event.target as Node)) return
      setContextMenu(null)
    }
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") setContextMenu(null)
    }

    window.addEventListener("pointerdown", handlePointerDown)
    window.addEventListener("keydown", handleKeyDown)
    return () => {
      window.removeEventListener("pointerdown", handlePointerDown)
      window.removeEventListener("keydown", handleKeyDown)
    }
  }, [contextMenu])

  const closeTerminal = async (
    terminalId: string,
    options?: { notifyParent?: boolean }
  ): Promise<void> => {
    if (!daemonTerminal) return
    renderedSequenceRef.current.delete(terminalId)
    closedTerminalIdsRef.current.add(terminalId)
    const remaining = recordsRef.current.filter((record) => record.id !== terminalId)
    recordsRef.current = remaining
    setRecords(remaining)
    if (options?.notifyParent !== false) onSessionRemoveRef.current(terminalId)

    try {
      await daemonTerminal.close(terminalId)
    } catch (caught) {
      if (daemonTerminal.signal.aborted) return
      setError(errorMessage(caught))
      const record = await daemonTerminal.get(terminalId).catch(() => undefined)
      if (!record || daemonTerminal.signal.aborted || (record.status !== "running" && record.status !== "stopping")) return
      closedTerminalIdsRef.current.delete(terminalId)
      setRecords(current => [...current.filter(item => item.id !== terminalId), record])
      onSessionUpsertRef.current(toTabInfo(record), false)
    }
  }

  useEffect(() => {
    if (!command || !daemonTerminal || claimedCommandRef.current === command.id) return

    if (command.type === "close") {
      claimedCommandRef.current = command.id
      void Promise.all(
        command.terminalIds.map((terminalId) => closeTerminal(terminalId, { notifyParent: false }))
      ).finally(() => {
        onCommandSettledRef.current(command.id)
      })
      return
    }

    if (!terminalReady) return

    if (command.type === "create") {
      claimedCommandRef.current = command.id
      void createTerminal().finally(() => {
        onCommandSettledRef.current(command.id)
      })
      return
    }

    if (!selectedProject?.available) {
      onCommandSettledRef.current(command.id)
      return
    }

    let cancelled = false
    void daemonTerminal
      .list()
      .then(async (nextRecords) => {
        if (cancelled || daemonTerminal.signal.aborted) return
        const nextVisibleRecords = visibleRecords(nextRecords)
        setRecords(nextVisibleRecords)
        const currentProjectRecords = nextVisibleRecords.filter(
          (record) => recordBelongsToSession(record, activeSession ?? { id: "", projectId: selectedProject.id })
        )
        if (currentProjectRecords.length === 0) {
          claimedCommandRef.current = command.id
          await createTerminal(undefined, nextRecords)
          return
        }
        onSessionsHydrateRef.current(currentProjectRecords.map(toTabInfo))
        const currentActive = currentProjectRecords.find(
          (record) => record.id === activeTerminalIdRef.current || record.id === selectedTerminalId
        )
        const firstRunning = currentProjectRecords.find((record) => record.status === "running")
        const firstRecord = currentActive ?? firstRunning ?? currentProjectRecords[0]
        setActiveTerminalId(firstRecord.id)
        onActiveTerminalChangeRef.current(firstRecord.id)
      })
      .catch((caught) => {
        if (!cancelled && !daemonTerminal.signal.aborted) setError(errorMessage(caught))
      })
      .finally(() => {
        if (!cancelled || claimedCommandRef.current === command.id) onCommandSettledRef.current(command.id)
      })

    return () => {
      cancelled = true
    }
  }, [
    command,
    createTerminal,
    daemonTerminal,
    selectedProject?.available,
    selectedProject?.id,
    activeSession,
    selectedTerminalId,
    terminalReady,
    visibleRecords,
  ])

  const restartTerminal = async (): Promise<void> => {
    const record = activeRecordRef.current
    if (!record || !daemonTerminal) return
    renderedSequenceRef.current.delete(record.id)
    const remaining = recordsRef.current.filter((item) => item.id !== record.id)
    setActiveTerminalId(null)
    setRecords(remaining)
    onSessionRemoveRef.current(record.id)

    try {
      await daemonTerminal.close(record.id)
      if (daemonTerminal.signal.aborted) return
      if (record.command) {
        const restarted = await daemonTerminal.create({
          scope: record.scope, runtime: record.runtime, source: record.source,
          name: record.name, shell: record.shell, command: record.command, cols: record.cols, rows: record.rows,
        })
        if (daemonTerminal.signal.aborted) return
        setRecords(current => [...current.filter(item => item.id !== record.id), restarted])
        const ownerId = record.scope.kind === "session" ? record.scope.sessionId : record.scope.projectId
        if (selectedProjectIdRef.current === ownerId) {
          setActiveTerminalId(restarted.id)
          onSessionUpsertRef.current(toTabInfo(restarted), true)
          onActiveTerminalChangeRef.current(restarted.id)
        }
      } else await createTerminal(record.name, remaining)
    } catch (caught) {
      if (!daemonTerminal.signal.aborted) setError(errorMessage(caught))
    }
  }

  useEffect(() => {
    for (const record of records) {
      if (record.command && recordBelongsToSession(record, activeSession ?? { id: "", projectId: selectedProject?.id })) {
        onSessionUpsertRef.current(toTabInfo(record), false)
      }
    }
  }, [records, activeSession, selectedProject?.id])

  const clearTerminal = (): void => {
    const record = activeRecordRef.current
    terminalRef.current?.clear()
    if (record?.status === "running" && daemonTerminal) {
      void daemonTerminal.write({ terminalId: record.id, data: "\x0c" }).catch(caught => {
        if (!daemonTerminal.signal.aborted) setError(errorMessage(caught))
      })
    }
  }

  const openContextMenu = (event: React.MouseEvent<HTMLDivElement>): void => {
    event.preventDefault()
    const terminal = terminalRef.current
    const selectedText = terminal?.hasSelection() ? terminal.getSelection() : ""
    const position = clampContextMenuPosition(event.clientX, event.clientY)
    setContextMenu({ ...position, selectedText })
  }

  const copySelection = async (): Promise<void> => {
    const selectedText = contextMenu?.selectedText
    setContextMenu(null)
    if (!selectedText) return
    await window.desktop.clipboard.writeText(selectedText)
    terminalRef.current?.focus()
  }

  const pasteClipboard = async (): Promise<void> => {
    setContextMenu(null)
    const record = activeRecordRef.current
    if (record?.status !== "running") return
    try {
      const text = await window.desktop.clipboard.readText()
      await pasteText(text)
    } catch (caught) { setError(errorMessage(caught)) }
  }

  const clearFromMenu = (): void => {
    setContextMenu(null)
    clearTerminal()
    terminalRef.current?.focus()
  }

  const restartFromMenu = async (): Promise<void> => {
    setContextMenu(null)
    await restartTerminal()
  }

  const closeFromMenu = async (): Promise<void> => {
    const record = activeRecordRef.current
    setContextMenu(null)
    if (record) await closeTerminal(record.id)
  }

  return (
    <section
      aria-hidden={!active}
      className={cn(
        "absolute inset-0 flex h-full min-h-0 flex-col bg-conversation transition-opacity duration-100",
        !active && "pointer-events-none opacity-0"
      )}
    >
      {activeRecord && <p className="px-3 pt-1 text-ui-caption text-ui-muted" title={`${activeRecord.shell} · ${activeRecord.cwd}`}>
        {activeRecord.command ? `${activeRecord.name} · ${terminalStatusLabel(activeRecord.status)} · ${activeRecord.command}` : activeRecord.shell} · {activeRecord.environmentKind === "wsl" ? `WSL${activeRecord.distribution ? ` · ${activeRecord.distribution}` : ""}` : activeRecord.environmentKind === "native" || activeRecord.runtime === "local" ? "本机" : "运行环境信息未返回"} · {activeRecord.cwd}
      </p>}
      <AlertDialog open={pasteConfirmation !== null} onOpenChange={(open) => { if (!open) settlePaste(false) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>确认粘贴 {pasteConfirmation?.lines} 行内容</AlertDialogTitle>
            <AlertDialogDescription>多行内容可能立即执行命令。确认后才会发送到当前终端。</AlertDialogDescription>
          </AlertDialogHeader>
          <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-md bg-muted p-3 text-xs">{pasteConfirmation?.preview}</pre>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={() => settlePaste(false)}>取消</AlertDialogCancel>
            <AlertDialogAction onClick={() => settlePaste(true)}>确认粘贴</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <div className="relative min-h-0 flex-1 bg-background/55">
        <div
          ref={containerRef}
          onContextMenu={openContextMenu}
          className="desktop-terminal h-full min-h-0 w-full p-2"
        />

        {contextMenu && (
          <TerminalContextMenu
            menuRef={contextMenuRef}
            state={contextMenu}
            canPaste={activeRecord?.status === "running"}
            canManage={Boolean(activeRecord)}
            onCopy={() => void copySelection()}
            onPaste={() => void pasteClipboard()}
            onClear={clearFromMenu}
            onRestart={() => void restartFromMenu()}
            onClose={() => void closeFromMenu()}
          />
        )}

        {(!selectedProject || !selectedProject.available) && (
          <div className="absolute inset-0 grid place-items-center bg-conversation/90 px-8 text-center backdrop-blur-sm">
            <div className="max-w-sm">
              <Folder className="mx-auto mb-3 size-9 text-ui-muted" strokeWidth={1.6} />
              <h2 className="text-base font-semibold text-ui-foreground">
                {selectedProject ? "项目目录不可用" : "未选择项目"}
              </h2>
              <p className="text-ui-small mt-2 leading-6 text-ui-muted">
                {selectedProject
                  ? "当前项目目录可能已被移动，请重新绑定目录后再启动终端。"
                  : "选择项目后，终端会在项目目录中启动。"}
              </p>
              {selectedProject && (
                <Button
                  type="button"
                  className="mt-4"
                  onClick={() => void rebindProject(selectedProject.id)}
                >
                  重新绑定目录
                </Button>
              )}
            </div>
          </div>
        )}

        {selectedProject?.available && !activeRecord && !creating && (
          <div className="absolute inset-0 grid place-items-center bg-conversation/84 px-8 text-center backdrop-blur-sm">
            <div>
              <SquareTerminal className="mx-auto mb-3 size-9 text-ui-muted" strokeWidth={1.6} />
              <p className="text-ui-small text-ui-muted">当前会话没有打开的终端</p>
              <p className="text-ui-caption mt-1 text-ui-muted">
                默认打开{agentEnvironment === "wsl" ? " WSL 终端" : "本机终端"}。
              </p>
              <div className="mt-4 flex justify-center">
                <Button type="button" disabled={!daemonTerminal} onClick={() => void createTerminal()}>
                  <Plus data-icon="inline-start" />
                  新建{agentEnvironment === "wsl" ? " WSL 终端" : "本机终端"}
                </Button>
              </div>
            </div>
          </div>
        )}

        {error && selectedProject?.available && (
          <div className="absolute right-3 bottom-3 max-w-[calc(100%-1.5rem)] rounded-lg border bg-popover px-3 py-2 text-xs text-popover-foreground shadow-lg">
            <span>{error}</span>
            <Button
              type="button"
              variant="link"
              onClick={() => setError(null)}
              className="ml-3 h-auto px-0 text-xs text-foreground"
            >
              关闭
            </Button>
          </div>
        )}
      </div>
    </section>
  )
}
