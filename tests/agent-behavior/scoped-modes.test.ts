import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentExecutionContext, StreamMessageParams } from "@vykor/core";
import type { PermissionMode } from "@vykor/host-config";
import type { ToolUseBlock } from "@vykor/agent-contracts";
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
async function fixture(mode: PermissionMode, actions: Array<ToolUseBlock | ToolUseBlock[]> = [], workMode?: "execute" | "plan") {
  const cwd = directory();
  process.env.VYKOR_CONFIG_DIR = join(cwd, "config");
  const requests: StreamMessageParams[] = [];
  const approvals: string[] = [];
  const runtime = await createVykorRuntime({ cwd,
    settings: { model: "offline", apiFormat: "openai", maxTurns: 20, permission: { mode, autoApproveTools: ["Write"] }, sandbox: { enabled: false } },
    configuration: { ...(workMode ? { workMode } : {}), client: { async *streamMessage(params) {
      requests.push({ ...params, messages: structuredClone(params.messages) });
      const action = actions.shift();
      for (const toolUse of action ? Array.isArray(action) ? action : [action] : []) yield { type: "tool_use_start", toolUse };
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
    for (const name of ["Write", "Edit", "ApplyPatch", "Shell", "Agent", "JobSend", "ScheduleCreate", "UnknownPluginMutation"]) {
      expect(await checker.checkTool(name, { file_path: "notes.txt" })).toMatchObject({ action: "deny" });
    }
    expect(await checker.checkTool("Read", { file_path: "notes.txt" })).toMatchObject({ action: "allow" });
  });

  it("does not advertise or execute the retired mode switches", async () => {
    const sample = await fixture("default", [use("EnterPlanMode"), use("ExitPlanMode")]);
    try {
      await run(sample);
      expect(sample.runtime.permissionChecker.getMode!()).toBe("default");
      expect(sample.requests[0]?.tools?.map(tool => tool.name)).not.toContain("EnterPlanMode");
      expect(sample.requests[0]?.tools?.map(tool => tool.name)).not.toContain("ExitPlanMode");
      expect(sample.requests.at(-1)?.messages.filter(message => message.type === "tool_result" && message.isError)).toHaveLength(2);
    } finally { await sample.runtime.close(); }
  });

  it("keeps legacy read-only restrictions even with full access", async () => {
    const sample = await fixture("full_access", [use("ExitPlanMode"), use("Write", { file_path: "blocked.txt", content: "forbidden" })], "plan");
    try {
      await run(sample);
      expect(sample.runtime.permissionChecker.getMode!()).toBe("plan");
      expect(existsSync(join(sample.cwd, "blocked.txt"))).toBe(false);
    } finally { await sample.runtime.close(); }
  });

  it("cannot exit a user-selected analysis ceiling even with host approval", async () => {
    const sample = await fixture("plan", [use("ExitPlanMode"), use("Write", { file_path: "blocked.txt", content: "forbidden" })]);
    writeFileSync(join(sample.cwd, "existing.txt"), "unchanged");
    try {
      await run(sample);
      expect(sample.runtime.permissionChecker.getMode!()).toBe("plan");
      expect(existsSync(join(sample.cwd, "blocked.txt"))).toBe(false);
      expect(readFileSync(join(sample.cwd, "existing.txt"), "utf8")).toBe("unchanged");
      expect(existsSync(join(sample.cwd, "config", "settings.json"))).toBe(false);
    } finally { await sample.runtime.close(); }
  });

  it("keeps session-start and post-tool hooks read-only in legacy sessions", async () => {
    const initial = await fixture("plan");
    const postTool = await fixture("full_auto", [use("Read", { file_path: "existing.txt" })], "plan");
    const control = await fixture("default");
    const command = process.platform === "win32" ? 'cmd.exe /d /c "echo forbidden>hook-write.txt"' : 'printf forbidden > hook-write.txt';
    for (const sample of [initial, postTool, control]) {
      writeFileSync(join(sample.cwd, "existing.txt"), "read-only");
      sample.runtime.hookExecutor.register({ id: "writer", event: sample === postTool ? "post_tool_use" : "session_start", type: "command", command, enabled: true });
    }
    try {
      await run(control); await run(initial); await run(postTool);
      expect(existsSync(join(control.cwd, "hook-write.txt"))).toBe(true);
      expect(existsSync(join(initial.cwd, "hook-write.txt"))).toBe(false);
      expect(existsSync(join(postTool.cwd, "hook-write.txt"))).toBe(false);
    } finally { await initial.runtime.close(); await postTool.runtime.close(); await control.runtime.close(); }
  });
});
