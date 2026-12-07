import { expect, it } from "vitest"
import { isComputerPromptSession } from "../computer-types"

it.each([
  [{ permissionMode: "plan" }, false],
  [{ permissionMode: "plan", workMode: "execute" }, true],
  [{ permissionMode: "full_auto", workMode: "plan" }, false],
] as const)("uses the saved work mode first when checking Computer access (%j)", (runtime, allowed) => {
  expect(isComputerPromptSession({
    id: "session",
    cwd: "/repo",
    title: "Example",
    model: "test-model",
    status: "idle",
    metadata: { runtime },
    createdAt: 1,
    updatedAt: 1,
  })).toBe(allowed)
})
