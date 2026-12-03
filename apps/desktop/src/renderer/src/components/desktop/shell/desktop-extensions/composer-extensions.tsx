import type { DesktopComposerPlacement } from "@vykor/protocol"
import { ComposerSlot } from "./composer-slot"
import { SessionActionButton, useSessionEntryActions } from "./session-entry-action"

export function ComposerExtensions({ placement }: { placement: DesktopComposerPlacement }) {
  const actions = useSessionEntryActions(placement)
  if (!actions) return null
  const { open, error } = actions
  const entries = actions.entries
    .filter((entry) => !entry.component)
    .sort((a, b) => a.pluginId.localeCompare(b.pluginId))
  if (!entries.length) return null

  return (
    <>
      <ComposerSlot
        placement={placement}
        entries={entries}
        renderEntry={(entry) => <SessionActionButton entry={entry} onOpen={open} />}
      />
      {error}
    </>
  )
}
