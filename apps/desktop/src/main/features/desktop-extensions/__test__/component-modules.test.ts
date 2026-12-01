import { expect, it } from "vitest"
import { ComponentModuleStore } from "../component-modules"

it("does not revive a retired module URL through another window or a later mount", async () => {
  const firstWindow = new ComponentModuleStore()
  const secondWindow = new ComponentModuleStore()
  const original = firstWindow.register(1, "same installed component", "export default 1")
  const other = secondWindow.register(2, "same installed component", "export default 1")
  firstWindow.revoke(original.mountId)
  expect(secondWindow.respond(new Request(original.url)).status).toBe(404)
  const replacement = firstWindow.register(1, "same installed component", "export default 1")
  expect(firstWindow.respond(new Request(original.url)).status).toBe(404)
  expect(await firstWindow.respond(new Request(replacement.url)).text()).toBe("export default 1")
  expect(await secondWindow.respond(new Request(other.url)).text()).toBe("export default 1")
})
