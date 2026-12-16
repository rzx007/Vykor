import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { VykorClient } from "@rzx/client";
import type { ApprovalMode } from "@vykor/agent-contracts/permissions";
import { createDefaultNodeAgent } from "@vykor/agent-runtime";
import { DESKTOP_SESSION_ORIGIN } from "@vykor/protocol";
import { openDesktopDocument } from "../../../packages/server/src/http/__test__/desktop-document-fixture.js";
import { VykorHttpServer } from "../../../packages/server/src/http/server.js";

const reviewer = vi.hoisted(() => ({ entered: undefined as (() => void) | undefined, held: undefined as Promise<void> | undefined, calls: 0 }));
vi.mock("@vykor/agent-runtime", async importOriginal => ({
  ...await importOriginal<typeof import("@vykor/agent-runtime")>(),
  createConfiguredApprovalReviewer: async () => ({ review: async () => {
    reviewer.calls++;
    reviewer.entered?.();
    await reviewer.held;
    return { decision: "approve", risk: "low", authorization: "task_implied", reason: "Fixture operation requested by user" };
  } }),
}));

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

it("switches Desktop approval modes during and after one Run while preserving pending approvals", async () => {
  const directory = mkdtempSync(join(tmpdir(), "vk-live-approval-"));
  const output = join(directory, "operations.txt");
  const modelEntered = [deferred(), deferred(), deferred(), deferred()];
  const modelReleased = [deferred(), deferred(), deferred(), deferred()];
  const reviewEntered = deferred(), reviewReleased = deferred();
  reviewer.entered = reviewEntered.resolve; reviewer.held = reviewReleased.promise; reviewer.calls = 0;
  let calls = 0, agents = 0;
  const token = "instance";
  const server = new VykorHttpServer({
    storePath: join(directory, "state.db"), token, logger: () => {},
    settings: { model: "offline", apiFormat: "openai", maxTurns: 6, permission: { mode: "ask" },
      sandbox: { enabled: false }, memory: { enabled: false }, plugins: { enabled: false } },
    createAgent: async ({ options }) => {
      agents++;
      const agent = await createDefaultNodeAgent({ ...options,
        tools: [...(options.tools ?? []), { name: "Step", description: "Perform requested fixture operation", inputSchema: { type: "object" },
          execute: async input => {
            appendFileSync(output, `${input.step}\n`);
            return { content: [{ type: "text", text: `completed ${input.step}` }] };
          } }],
        client: { async *streamMessage() {
          const step = ++calls;
          if (step <= 4) {
            modelEntered[step - 1]!.resolve();
            if (step > 1) await modelReleased[step - 1]!.promise;
            yield { type: "tool_use_start", toolUse: { type: "tool_use", id: `step-${step}`, name: "Step", input: { step } } };
            yield { type: "complete", stopReason: "tool_use" };
          } else yield { type: "complete", stopReason: "end_turn" };
        } },
      });
      return { agent, host: agent.host };
    },
  });
  const { application: app, store } = server;
  let document: Awaited<ReturnType<typeof openDesktopDocument>> | undefined;
  try {
    const { url } = await server.listen();
    document = await openDesktopDocument(url, token, DESKTOP_SESSION_ORIGIN);
    const desktopHeaders = document.headers;
    const client = new VykorClient({ baseUrl: url, token, fetch: (url, init) => {
      const headers = new Headers(init?.headers);
      for (const [header, value] of Object.entries(desktopHeaders)) headers.set(header, value);
      return fetch(url, { ...init, headers });
    } });
    const session = app.commands.createSession({ cwd: directory, model: "offline" });
    const switchMode = async (permissionMode: ApprovalMode) => {
      const updated = await client.session.configure({ sessionID: session.id, permissionMode });
      expect(updated.metadata.runtime).toMatchObject({ approvalMode: permissionMode });
    };
    const admitted = await app.interactions.admitPrompt(session.id, { items: [{ type: "text", text: "Complete the four fixture operations." }] });
    const pending = () => store.permissions.list({ sessionId: session.id, status: "pending" });
    await vi.waitFor(() => expect(pending(), JSON.stringify({ calls, agents, run: store.runs.getRun(admitted.run!.id) })).toHaveLength(1), { timeout: 10_000 });
    const original = pending()[0]!;
    const revision = store.sessions.get(session.id)!.metadata.runtimeRevision ?? 0;
    await expect(client.session.configure({ sessionID: session.id, workMode: "plan" })).rejects.toMatchObject({ status: 409 });
    await switchMode("full_access");
    expect(store.sessions.get(session.id)!.metadata.runtimeRevision).toBe(revision);
    expect(store.permissions.get(original.id)?.status).toBe("pending");
    app.permissions.reply({ requestId: original.id, status: "approved", decision: "once" });

    await modelEntered[1]!.promise;
    modelReleased[1]!.resolve();
    await modelEntered[2]!.promise;
    expect(readFileSync(output, "utf8")).toBe("1\n2\n");
    expect(store.permissions.list({ sessionId: session.id })).toHaveLength(1);

    await switchMode("auto_review");
    modelReleased[2]!.resolve();
    await reviewEntered.promise;
    const automatic = pending()[0]!;
    expect(automatic.payload.approvalMode).toBe("auto_review");
    await switchMode("ask");
    reviewReleased.resolve();
    await modelEntered[3]!.promise;
    expect(store.permissions.get(automatic.id)?.status).toBe("approved");
    expect(readFileSync(output, "utf8")).toBe("1\n2\n3\n");

    modelReleased[3]!.resolve();
    await vi.waitFor(() => expect(pending()).toHaveLength(1));
    expect(pending()[0]!.payload.approvalMode).toBe("ask");
    app.permissions.reply({ requestId: pending()[0]!.id, status: "approved", decision: "once" });
    expect(await app.runControl.awaitRun(session.id, admitted.run!.id)).toMatchObject({ status: "completed" });
    expect(readFileSync(output, "utf8")).toBe("1\n2\n3\n4\n");
    expect(reviewer.calls).toBe(1);
    expect(agents).toBe(1);
    await switchMode("auto_review");
  } finally {
    for (const gate of modelReleased) gate.resolve();
    reviewReleased.resolve();
    try {
      try { await document?.close(); } finally { await server.close(); }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
});
