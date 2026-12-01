import type { DesktopComposerPlacement } from "@vykor/protocol"
import { ComposerComponent } from "./composer-component"
import { ComposerSlot } from "./composer-slot"
import { SessionActionButton, useSessionEntryActions } from "./session-entry-action"

export function ComposerExtensions({ placement }: { placement: DesktopComposerPlacement }) {
  const actions = useSessionEntryActions(placement)
  if (!actions) return null
  const { sessionId, connectionGeneration, extensionSessionGeneration, open, error } = actions
  const entries = actions.entries
    .filter((entry) => !entry.component || extensionSessionGeneration !== undefined)
    .sort((a, b) => a.pluginId.localeCompare(b.pluginId))
  if (!entries.length) return null

  return (
    <>
      <ComposerSlot
        placement={placement}
        entries={entries}
        renderEntry={(entry) =>
          entry.component ? (
            <ComposerComponent
              key={JSON.stringify([
                connectionGeneration,
                extensionSessionGeneration,
                sessionId,
                entry.scope,
                entry.version,
                entry.packageDigest,
                entry.approvedCapabilities,
              ])}
              entry={entry}
              placement={placement}
              sessionId={sessionId}
              generation={connectionGeneration}
            />
          ) : (
            <SessionActionButton entry={entry} onOpen={open} />
          )
        }
      />
      {error}
    </>
  )
}
