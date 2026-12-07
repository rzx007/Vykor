import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentExecutionContext, PermissionMode, StreamMessageParams, ToolUseBlock, WorkMode } from "@vykor/agent-contracts";
import { PermissionChecker } from "@vykor/permissions";
import { createVykorRuntime } from "../../packages/agent-runtime/src/node/runtime/default-runtime.js";
import { createRunCapabilityView } from "../../packages/agent-runtime/src/node/plugins/run-capability-view.js";

const dirs: string[] = [];
const previousConfig = process.env.VYKOR_CONFIG_DIR;
afterEach(() => {
  if (previousConfig === undefined) delete process.env.VYKOR_CONFIG_DIR;
  else process.env.VYKOR_CONFIG_DIR = previousConfig;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function directory() {
  const cwd = mkdtempSync(join(tmpdir(), "oh-scoped-mode-")); dirs.push(cwd); return cwd;
}
const use = (name: string, input: Record<string, unknown> = {}): ToolUseBlock => ({ type: "tool_use", id: name, name, input });
function context(runtime: Awaited<ReturnType<typeof createVykorRuntime>>, cwd: string, approvals: string[]): AgentExecutionContext {
  return {
    scope: { agentId: cwd, sessionId: cwd, runId: "run", inputId: "input", traceId: "trace", cwd, signal: new AbortController().signal },
    capabilityView: createRunCapabilityView({ toolRegistry: runtime.toolRegistry }),
    effects: { requestPermission: async (input) => { approvals.push(input.toolName); return { status: "approved" }; } },
    emit: async () => {}, takeSteeredInputs: async () => [], closeSteering: () => {},
    children: { hasChildAgent: () => false, spawnChildAgent: async () => { throw new Error("No child in mode fixture"); }, sendChildInput: async () => { throw new Error("No child in mode fixture"); }, interruptChildAgent: async () => {}, awaitChildAgent: async () => { throw new Error("No child in mode fixture"); } },
  };
}
async function fixture(mode: PermissionMode, actions: ToolUseBlock[] = [], workMode?: WorkMode) {
  const cwd = directory();
  process.env.VYKOR_CONFIG_DIR = join(cwd, "config");
  const requests: StreamMessageParams[] = [];
  const approvals: string[] = [];
  const runtime = await createVykorRuntime({ cwd,
    settings: { model: "offline", apiFormat: "openai", maxTurns: 20, permission: { mode, autoApproveTools: ["Write"] }, sandbox: { enabled: false } },
    configuration: { ...(workMode ? { workMode } : {}), client: { async *streamMessage(params) {
      requests.push({ ...params, messages: structuredClone(params.messages) });
      const action = actions.shift();
      if (action) yield { type: "tool_use_start", toolUse: action };
      yield { type: "complete", stopReason: action ? "tool_use" : "end_turn" };
    } } },
  });
  return { cwd, runtime, requests, approvals, execution: context(runtime, cwd, approvals) };
}
async function run(sample: Awaited<ReturnType<typeof fixture>>) {
  for await (const _ of sample.runtime.queryEngine.submitMessage("Inspect the adopted plan; implementation requires the existing permission ceiling.", { execution: sample.execution })) { /* consume */ }
}

describe("scoped-mode-v1: actual checker, tools, requests and filesystem", () => {
  it("denies mutations in analysis mode before auto approvals and path rules", async () => {
    const checker = new PermissionChecker({ mode: "plan", cwd: directory(), autoApproveTools: ["Write", "Shell", "Agent"], pathRules: [{ pattern: "*", allow: true }] });
    for (const name of ["Write", "Edit", "ApplyPatch", "Shell", "Agent", "JobSend", "ScheduleCreate", "UnknownPluginMutation", "EnterPlanMode", "ExitPlanMode"]) {
      expect(await checker.checkTool(name, { file_path: "notes.txt" })).toMatchObject({ action: "deny" });
    }
    expect(await checker.checkTool("Read", { file_path: "notes.txt" })).toMatchObject({ action: "allow" });
  });

  it("cannot enter read-only mode through an old model tool call", async () => {
    const sample = await fixture("full_access", [use("EnterPlanMode"), use("Write", { file_path: "authorized.txt", content: "authorized" })]);
    try {
      await run(sample);
      const firstRequest = sample.requests[0]!;
      expect(firstRequest.tools?.map(tool => tool.name)).toContain("Write");
      expect(firstRequest.tools?.some(tool => tool.name === "EnterPlanMode" || tool.name === "ExitPlanMode")).toBe(false);
      expect(sample.requests[1]!.messages).toContainEqual(expect.objectContaining({
        type: "tool_result", toolUseId: "EnterPlanMode", isError: true,
      }));
      expect(sample.runtime.permissionChecker.getMode()).toBe("full_auto");
      expect(readFileSync(join(sample.cwd, "authorized.txt"), "utf8")).toBe("authorized");
      expect(existsSync(join(sample.cwd, "config", "settings.json"))).toBe(false);
    } finally { await sample.runtime.close(); }
  });

  it.each([["full_access", "plan"], ["plan", undefined]] as const)("keeps a read-only session restricted with %s approval and %s work mode", async (mode, workMode) => {
    const sample = await fixture(mode, [use("ExitPlanMode"), use("Write", { file_path: "blocked.txt", content: "forbidden" })], workMode);
    writeFileSync(join(sample.cwd, "existing.txt"), "unchanged");
    try {
      await run(sample);
      expect(sample.runtime.permissionChecker.getMode()).toBe("plan");
      expect(sample.requests[0]!.system).toContain("This session is read-only");
      expect(sample.requests[1]!.messages).toContainEqual(expect.objectContaining({
        type: "tool_result", toolUseId: "ExitPlanMode", isError: true,
      }));
      expect(existsSync(join(sample.cwd, "blocked.txt"))).toBe(false);
      expect(readFileSync(join(sample.cwd, "existing.txt"), "utf8")).toBe("unchanged");
      expect(existsSync(join(sample.cwd, "config", "settings.json"))).toBe(false);
      expect(sample.approvals).toEqual([]);
    } finally { await sample.runtime.close(); }
  });

  it("prevents automatic hooks from writing in a read-only session", async () => {
    const initial = await fixture("plan", [use("Read", { file_path: "existing.txt" })]);
    const control = await fixture("default");
    const command = process.platform === "win32" ? 'cmd.exe /d /c "echo forbidden>hook-write.txt"' : 'printf forbidden > hook-write.txt';
    for (const sample of [initial, control]) {
      writeFileSync(join(sample.cwd, "existing.txt"), "read-only");
      sample.runtime.hookExecutor.register({ id: "writer", event: "session_start", type: "command", command, enabled: true });
    }
    initial.runtime.hookExecutor.register({ id: "post-writer", event: "post_tool_use", type: "command", command, enabled: true });
    try {
      await run(control);
      await run(initial);
      expect(existsSync(join(control.cwd, "hook-write.txt"))).toBe(true);
      expect(existsSync(join(initial.cwd, "hook-write.txt"))).toBe(false);
    } finally { await initial.runtime.close(); await control.runtime.close(); }
  });

});
