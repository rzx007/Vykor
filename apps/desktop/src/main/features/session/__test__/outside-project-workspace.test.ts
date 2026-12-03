import { join, resolve } from "node:path"
import { expect, it } from "vitest"
import { isLegacyOutsideProjectWorkspacePath } from "../outside-project-workspace"

it("recognizes the exact legacy workspace without admitting adjacent directories", () => {
  const documents = resolve("fixture-documents")
  const legacy = join(documents, "Vykor", "2026-08-24")
  expect(isLegacyOutsideProjectWorkspacePath(join(legacy, "x5"), documents)).toBe(true)
  expect(isLegacyOutsideProjectWorkspacePath(join(legacy, "x5", "nested"), documents)).toBe(false)
  expect(isLegacyOutsideProjectWorkspacePath(join(legacy, "x0"), documents)).toBe(false)
  expect(isLegacyOutsideProjectWorkspacePath(join(documents, "Vykor-old", "2026-08-24", "x5"), documents)).toBe(false)
})
