import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { createRequire } from "node:module"
import test from "node:test"
import { buildSessionTrajectoryArchive } from "../build.mjs"

const desktop = createRequire(new URL("../../../../apps/desktop/package.json", import.meta.url))
const JSZip = desktop("jszip")

test("ships the source license in the trajectory installation archive", async () => {
  const { archive } = await buildSessionTrajectoryArchive()
  const zip = await JSZip.loadAsync(archive)
  const license = zip.file("LICENSE")
  assert.ok(license, "installation archive must include LICENSE")
  assert.deepEqual(await license.async("nodebuffer"), await readFile(new URL("../LICENSE", import.meta.url)))
})
