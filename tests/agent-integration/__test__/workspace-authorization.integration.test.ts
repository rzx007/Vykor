import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createDefaultNodeAgent } from "@vykor/agent-runtime";
import type { ApprovalMode, ApprovalReviewInput, ToolResult } from "@vykor/agent-contracts";
import { SessionStore } from "@vykor/services";
import { DaemonApplication } from "../../../packages/server/src/application/daemon-application.js";
import * as shellProcess from "../../../packages/sandbox/src/process/shell.js";

const reviews = vi.hoisted(() => ({ inputs: [] as ApprovalReviewInput[], deny: false }));
vi.mock("@vykor/agent-runtime", async importOriginal => ({
  ...await importOriginal<typeof import("@vykor/agent-runtime")>(),
  createConfiguredApprovalReviewer: async () => ({ review: async (input: ApprovalReviewInput) => {
    reviews.inputs.push(input);
    return { decision: reviews.deny ? "deny" : "approve", risk: "low", authorization: "task_implied", reason: "Offline review fixture" };
  } }),
}));

async function fixture(approvalMode: ApprovalMode, options: { sandbox?: boolean; wsl?: string } = {}) {
  const a = mkdtempSync(join(tmpdir(), "vk-workspace-a-"));
  const b = mkdtempSync(join(process.env.VYKOR_TEST_EXTERNAL_TEMP ?? tmpdir(), "vk-workspace-b-"));
  const store = new SessionStore({ path: join(a, "state.db") });
  const script = { name: "", input: {} as Record<string, unknown>, result: undefined as ToolResult | undefined };
  let sequence = 0;
  reviews.inputs.length = 0;
  reviews.deny = false;
  const app = new DaemonApplication({
    store, log: () => {}, executionSurface: "desktop_managed",
    settings: { model: "offline", apiFormat: "openai", maxTurns: 3, permission: { mode: approvalMode },
      sandbox: { enabled: options.sandbox ?? false }, memory: { enabled: false }, plugins: { enabled: false },
      ...(options.wsl ? { agentEnvironment: { kind: "wsl", distribution: options.wsl } } : {}) },
    createAgent: async ({ options }) => {
      const agent = await createDefaultNodeAgent({ ...options, client: { async *streamMessage(params) {
        const last = params.messages.at(-1);
        if (last?.type === "tool_result") {
          script.result = { content: last.content, isError: last.isError };
          yield { type: "complete", stopReason: "end_turn" };
          return;
        }
        yield { type: "tool_use_start", toolUse: { type: "tool_use", id: `workspace-call-${++sequence}`, name: script.name, input: script.input } };
        yield { type: "complete", stopReason: "tool_use" };
      } } });
      return { agent, host: agent.host };
    },
  });
  await app.ready();
  const session = app.commands.createSession({ cwd: a, model: "offline", metadata: { runtime: { approvalMode } } });
  return {
    a, b, store, session, app,
    async start(name: string, input: Record<string, unknown>) {
      Object.assign(script, { name, input, result: undefined });
      const instruction = `Run ${name} with these arguments in this task: ${JSON.stringify(input)}`;
      const admitted = await app.interactions.admitPrompt(session.id, { items: [{ type: "text", text: instruction }] });
      const runId = admitted.run!.id;
      return {
        runId, instruction,
        async result() {
          expect(await app.runControl.awaitRun(session.id, runId)).toMatchObject({ status: "completed" });
          expect(script.result).toBeDefined();
          return script.result!;
        },
      };
    },
    async approval(runId: string) {
      return vi.waitFor(() => {
        const request = store.permissions.list({ sessionId: session.id, status: "pending" }).find(item => item.runId === runId);
        expect(request).toBeDefined();
        return request!;
      }, { timeout: 15_000 });
    },
    async close() {
      await app.close();
      store.close();
      rmSync(a, { recursive: true, force: true });
      rmSync(b, { recursive: true, force: true });
    },
  };
}

const resultText = (result: ToolResult) => result.content.map(block => block.type === "text" ? block.text : "").join("\n");
const install = `${process.platform === "win32" ? "npm.cmd" : "npm"} install --offline --ignore-scripts --no-audit --no-fund`;
function packageDirectory(path: string) {
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, "package.json"), JSON.stringify({ name: "workspace-authorization-test", version: "1.0.0" }));
  return path;
}

it.each(["ask", "auto_review", "full_access"] as const)("executes external files, search, patch and all three Shell paths in %s", async mode => {
  const f = await fixture(mode);
  try {
    async function run(name: string, input: Record<string, unknown>, target: string) {
      const run = await f.start(name, input);
      if (mode === "ask") {
        const approval = await f.approval(run.runId);
        expect(approval).toMatchObject({ toolName: name, payload: { confirmation: "once", input } });
        expect(approval.payload.reason).toContain(target);
        f.app.permissions.reply({ requestId: approval.id, status: "approved", decision: name === "Read" ? "session" : "once" });
      }
      const result = await run.result();
      expect(result.isError, resultText(result)).not.toBe(true);
      if (mode === "auto_review") {
        expect(reviews.inputs.at(-1)).toMatchObject({ tool: { name }, input });
        expect(reviews.inputs.at(-1)?.evidence.accessBoundary).toContain(JSON.stringify(target));
        expect(JSON.stringify(reviews.inputs.at(-1)?.evidence)).toContain("Run " + name);
      }
      return resultText(result);
    }
    const external = join(f.b, "note.txt");
    await run("Write", { file_path: external, content: "alpha\n" }, external);
    expect(await run("Read", { file_path: external }, external)).toContain("alpha");
    expect(await run("Read", { file_path: external }, external)).toContain("alpha");
    await run("Edit", { file_path: external, old_string: "alpha", new_string: "beta" }, external);
    expect(await run("Glob", { path: f.b, pattern: "*.txt" }, f.b)).toContain("note.txt");
    expect(await run("Grep", { path: f.b, pattern: "beta" }, f.b)).toContain("note.txt");
    const source = join(f.b, "sample.ts");
    writeFileSync(source, "function workspaceSymbol() {}\n");
    expect(await run("Lsp", { operation: "document_symbol", filePath: source }, source)).toContain("workspaceSymbol");
    const notebook = join(f.b, "sample.ipynb");
    await run("NotebookEdit", { path: notebook, cellIndex: 0, newSource: "fixture cell" }, notebook);
    expect(readFileSync(notebook, "utf8")).toContain("fixture cell");
    const patch = crossDirectoryPatch(external);
    await run("ApplyPatch", { patch }, external);
    expect(readFileSync(external, "utf8")).toBe("patched\n");
    expect(readFileSync(join(f.a, "inside.txt"), "utf8")).toBe("inside\n");

    packageDirectory(f.a);
    for (const entry of ["foreground", "automatic", "explicit"] as const) {
      const workdir = packageDirectory(join(f.b, entry));
      const input = { command: install, workdir, ...(entry === "foreground" ? { timeout: 45_000 } : {}),
        ...(entry === "explicit" ? { description: "Install fixture package" } : {}) };
      const output = await run(entry === "explicit" ? "BackgroundShellCreate" : "Shell", input, workdir);
      if (entry !== "foreground") {
        const { jobId } = JSON.parse(output.split("\n", 1)[0]!);
        await vi.waitFor(() => expect(f.store.runs.getSessionTask(jobId)).toMatchObject({ sessionId: f.session.id, cwd: f.a, status: "completed" }), { timeout: 20_000 });
      }
      const lock = JSON.parse(readFileSync(join(workdir, "package-lock.json"), "utf8"));
      expect(lock.name).toBe("workspace-authorization-test");
      expect(existsSync(join(f.a, "package-lock.json"))).toBe(false);
    }
    const approvals = f.store.permissions.list({ sessionId: f.session.id });
    expect(approvals).toHaveLength(mode === "full_access" ? 0 : 12);
    expect(approvals.every(request => request.decision === "once")).toBe(true);
  } finally { await f.close(); }
}, 90_000);

function crossDirectoryPatch(external: string) {
  const target = external.replaceAll("\\", "/");
  return `--- /dev/null\n+++ b/inside.txt\n@@ -0,0 +1 @@\n+inside\n--- ${target}\n+++ ${target}\n@@ -1 +1 @@\n-beta\n+patched\n`;
}

it.each(["deny", "cancel", "review-deny"] as const)("%s prevents Shell launches and partial patch writes", async decision => {
  const f = await fixture(decision === "review-deny" ? "auto_review" : "ask");
  const launch = vi.spyOn(shellProcess, "createShellProcess");
  reviews.deny = decision === "review-deny";
  try {
    async function stop(name: string, input: Record<string, unknown>) {
      const run = await f.start(name, input);
      if (decision === "review-deny") {
        expect((await run.result()).isError).toBe(true);
        expect(f.store.permissions.list({ sessionId: f.session.id }).find(item => item.runId === run.runId)?.status).toBe("denied");
        return;
      }
      const request = await f.approval(run.runId);
      if (decision === "deny") {
        f.app.permissions.reply({ requestId: request.id, status: "denied", decision: "once" });
        expect((await run.result()).isError).toBe(true);
        return;
      }
      expect(f.app.runControl.interruptRun(f.session.id, run.runId).interrupted).toBe(true);
      expect(await f.app.runControl.awaitRun(f.session.id, run.runId)).toMatchObject({ status: "interrupted" });
      expect(f.store.permissions.get(request.id)?.status).not.toBe("pending");
      expect(() => f.app.permissions.reply({ requestId: request.id, status: "approved", decision: "once" })).toThrow();
    }
    packageDirectory(f.a);
    packageDirectory(f.b);
    const command = `node -e "require('node:fs').writeFileSync('started.txt','yes')"; ${install}`;
    await stop("Shell", { command, workdir: f.b, timeout: 30_000 });
    await stop("Shell", { command, workdir: f.b });
    await stop("BackgroundShellCreate", { command, description: "Install fixture package", workdir: f.b });
    expect(launch).not.toHaveBeenCalled();
    expect(f.store.runs.listSessionTasks(f.session.id)).toEqual([]);
    for (const directory of [f.a, f.b]) {
      expect(existsSync(join(directory, "started.txt"))).toBe(false);
      expect(existsSync(join(directory, "package-lock.json"))).toBe(false);
    }
    const external = join(f.b, "note.txt");
    writeFileSync(external, "beta\n");
    await stop("ApplyPatch", { patch: crossDirectoryPatch(external) });
    expect(existsSync(join(f.a, "inside.txt"))).toBe(false);
    expect(readFileSync(external, "utf8")).toBe("beta\n");
  } finally { launch.mockRestore(); await f.close(); }
});

it("expires a path approval when an alias points somewhere else at dispatch", async () => {
  const f = await fixture("ask");
  try {
    const first = packageDirectory(join(f.b, "first"));
    const second = packageDirectory(join(f.b, "second"));
    const alias = join(f.a, "alias");
    const type = process.platform === "win32" ? "junction" : "dir";
    symlinkSync(first, alias, type);
    const run = await f.start("Shell", { command: install, workdir: alias, timeout: 30_000 });
    const approval = await f.approval(run.runId);
    expect(approval.payload.reason).toContain(first);
    unlinkSync(alias);
    symlinkSync(second, alias, type);
    f.app.permissions.reply({ requestId: approval.id, status: "approved", decision: "once" });
    expect(resultText(await run.result())).toContain("Workspace target changed before dispatch");
    for (const directory of [f.a, first, second]) expect(existsSync(join(directory, "package-lock.json"))).toBe(false);
  } finally { await f.close(); }
});

it("lets an approved external file through the enabled filesystem sandbox", async () => {
  const f = await fixture("ask", { sandbox: true });
  try {
    const target = join(f.b, "sandbox.txt");
    for (const name of ["Write", "Read"]) {
      const run = await f.start(name, { file_path: target, ...(name === "Write" ? { content: "sandbox fixture\n" } : {}) });
      const request = await f.approval(run.runId);
      expect(request.payload.reason).toContain(target);
      f.app.permissions.reply({ requestId: request.id, status: "approved", decision: "once" });
      const result = await run.result();
      expect(result.isError, resultText(result)).not.toBe(true);
    }
    expect(readFileSync(target, "utf8")).toBe("sandbox fixture\n");
  } finally { await f.close(); }
});

const wsl = process.platform === "win32" ? process.env.VYKOR_TEST_WSL_DISTRO : undefined;
it.skipIf(!wsl)("runs an approved WSL background process in the external drive's mounted path", async () => {
  const f = await fixture("ask", { wsl });
  try {
    const run = await f.start("BackgroundShellCreate", {
      workdir: f.b, description: "Record WSL cwd", command: "pwd > started.txt",
    });
    const request = await f.approval(run.runId);
    expect(request.payload.reason).toContain("/mnt/");
    f.app.permissions.reply({ requestId: request.id, status: "approved", decision: "once" });
    const result = await run.result();
    expect(result.isError, resultText(result)).not.toBe(true);
    const { jobId } = JSON.parse(resultText(result).split("\n", 1)[0]!);
    await vi.waitFor(() => expect(f.store.runs.getSessionTask(jobId)).toMatchObject({ sessionId: f.session.id, cwd: f.a, status: "completed" }));
    const actual = readFileSync(join(f.b, "started.txt"), "utf8").trim();
    expect(actual).toMatch(/^\/mnt\//);
    expect(request.payload.reason).toContain(actual);
    expect(existsSync(join(f.a, "started.txt"))).toBe(false);
  } finally { await f.close(); }
});
