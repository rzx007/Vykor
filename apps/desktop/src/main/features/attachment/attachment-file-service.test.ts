import { access, readFile } from "node:fs/promises"
import { basename, join } from "node:path"
import { afterEach, expect, it, vi } from "vitest"
import { cleanupTemporaryDirectories, createService, readAccess, readyAsset, temporaryDirectory } from "./__test__/attachment-test-fixtures"

afterEach(cleanupTemporaryDirectories)

it.each(["report.txt", "中文附件 #1%20.pdf", "中文附件 #1%20.docx"])("opens and saves %s from the authorized daemon copy", async displayName => {
  const temporaryRoot = await temporaryDirectory()
  const savePath = join(temporaryRoot, "saved.txt")
  const paths: string[] = []
  const service = createService({ temporaryRoot,
    openPath: async path => { paths.push(path); return "" },
    chooseSavePath: async name => { expect(name).toBe(displayName); return savePath },
  })
  const original = readAccess({ get: async id => readyAsset(id, displayName) })
  await service.openAttachment("asset", original)
  expect(paths).toHaveLength(1)
  expect(basename(paths[0]!)).toBe(displayName)
  expect(paths[0]!.startsWith(temporaryRoot)).toBe(true)
  expect(await readFile(paths[0]!, "utf8")).toBe("data")
  expect(await service.saveAs("asset", original)).toEqual({ saved: true })
  expect(await readFile(savePath, "utf8")).toBe("data")
  await service.cleanupTemporaryFiles()
  await expect(access(paths[0]!)).rejects.toBeDefined()
})

it("does not download or save after the original grant is revoked while choosing a path", async () => {
  const temporaryRoot = await temporaryDirectory()
  const controller = new AbortController()
  const download = vi.fn(async () => new Response("data"))
  const writeFile = vi.fn()
  const service = createService({ temporaryRoot, fileSystem: { writeFile },
    chooseSavePath: async () => { controller.abort(); return join(temporaryRoot, "should-not-exist") },
  })
  await expect(service.saveAs("asset", readAccess({ signal: controller.signal, download }))).rejects.toThrow()
  expect(download).not.toHaveBeenCalled()
  expect(writeFile).not.toHaveBeenCalled()
})

it("stops before native opening when a late download finishes after revocation", async () => {
  const temporaryRoot = await temporaryDirectory()
  const controller = new AbortController()
  const openPath = vi.fn(async () => "")
  const service = createService({ temporaryRoot, openPath })
  const original = readAccess({ signal: controller.signal, download: async () => {
    controller.abort(); return new Response("data")
  } })
  await expect(service.openAttachment("asset", original)).rejects.toThrow()
  expect(openPath).not.toHaveBeenCalled()
})
