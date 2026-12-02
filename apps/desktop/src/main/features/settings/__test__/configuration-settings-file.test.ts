import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it, vi } from "vitest"
import { ConfigurationSettingsChannels } from "../../../../shared/configuration-settings-types"

const { showOpenDialog, showSaveDialog } = vi.hoisted(() => ({
  showOpenDialog: vi.fn(),
  showSaveDialog: vi.fn(),
}))
vi.mock("electron", () => ({ dialog: { showOpenDialog, showSaveDialog } }))
import { configurationSettingsIpcContribution } from "../configuration-settings-ipc"

it("uses the selected local files for configuration JSON and refuses oversized reads", async () => {
  const directory = await mkdtemp(join(tmpdir(), "vykor-config-files-"))
  try {
    const selected = join(directory, "settings.json")
    const handlers = configurationSettingsIpcContribution.register(undefined as never)
    const save = handlers.find(({ channel }) => channel === ConfigurationSettingsChannels.saveFile)!.handler
    const read = handlers.find(({ channel }) => channel === ConfigurationSettingsChannels.readFile)!.handler
    const configuration = { version: 1, groups: { general: { maxTurns: 75 } } }
    showSaveDialog.mockResolvedValue({ canceled: false, filePath: selected })
    expect(await save(undefined as never, configuration)).toBe(selected)
    expect(JSON.parse(await readFile(selected, "utf8"))).toEqual(configuration)

    showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [selected] })
    expect(await read(undefined as never)).toEqual({ name: "settings.json", value: configuration })
    await writeFile(selected, Buffer.alloc(2 * 1024 * 1024 + 1))
    await expect(read(undefined as never)).rejects.toThrow("超过 2 MiB")
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
