import { dialog } from "electron"
import { open, writeFile } from "node:fs/promises"
import { basename } from "node:path"
import type { ConfigurationSettingsAPI } from "../../../shared/configuration-settings-types"

const maxConfigurationBytes = 2 * 1024 * 1024

export const configurationSettingsService: ConfigurationSettingsAPI = {
  async saveFile(value) {
    if (value?.version !== 1 || !value.groups || typeof value.groups !== "object")
      throw new Error("配置导出数据无效。")
    const contents = JSON.stringify(value, null, 2)
    const result = await dialog.showSaveDialog({
      title: "导出非机密配置",
      defaultPath: "vykor-settings.json",
      filters: [{ name: "JSON", extensions: ["json"] }],
    })
    if (result.canceled || !result.filePath) return null
    await writeFile(result.filePath, contents, { encoding: "utf8", mode: 0o600 })
    return result.filePath
  },

  async readFile() {
    const selected = await dialog.showOpenDialog({
      title: "导入配置",
      properties: ["openFile"],
      filters: [{ name: "JSON", extensions: ["json"] }],
    })
    const path = selected.filePaths[0]
    if (selected.canceled || !path) return null
    const file = await open(path, "r")
    try {
      const info = await file.stat()
      if (!info.isFile()) throw new Error("请选择配置文件。")
      if (info.size > maxConfigurationBytes) throw new Error("配置文件超过 2 MiB。")
      const chunks: Buffer[] = []
      for await (const chunk of file.createReadStream({ end: maxConfigurationBytes, autoClose: false }))
        chunks.push(chunk)
      const contents = Buffer.concat(chunks)
      if (contents.length > maxConfigurationBytes) throw new Error("配置文件超过 2 MiB。")
      return { name: basename(path), value: JSON.parse(contents.toString("utf8")) as unknown }
    } finally {
      await file.close()
    }
  },
}
