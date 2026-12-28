import { describe, expect, it } from "vitest"
import type { DesktopSessionView } from "@shared/session-types"
import { isAgentUsingBrowser } from "../browser-agent-activity"

const view = (runStatus: string, parts: object[]) =>
  ({
    session: { id: "s" },
    runs: [{ id: "run", status: runStatus }],
    messages: [{ id: "m", runId: "run" }],
    parts: parts.map((part) => ({ messageId: "m", metadata: {}, ...part })),
  }) as unknown as DesktopSessionView

const call = { type: "tool", toolName: "Browser", toolUseId: "t1", status: "running" }

describe("isAgentUsingBrowser", () => {
  it("is true while a browser tool call of an active run is unfinished", () => {
    expect(isAgentUsingBrowser(view("running", [call]), "s")).toBe(true)
  })

  it("is false once the call has a result, or the run has ended", () => {
    const result = { type: "tool_result", toolUseId: "t1", status: "completed" }
    expect(isAgentUsingBrowser(view("running", [call, result]), "s")).toBe(false)
    expect(isAgentUsingBrowser(view("interrupted", [call]), "s")).toBe(false)
  })

  it("ignores other tools and other conversations", () => {
    expect(isAgentUsingBrowser(view("running", [{ ...call, toolName: "Read" }]), "s")).toBe(false)
    expect(isAgentUsingBrowser(view("running", [call]), "another")).toBe(false)
    expect(isAgentUsingBrowser(null, "s")).toBe(false)
  })
})
