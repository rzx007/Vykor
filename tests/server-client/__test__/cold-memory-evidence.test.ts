import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { VykorClient } from "@rzx/client";
import { createDefaultNodeAgent } from "@vykor/agent-runtime";
import { getProjectMemoryDir } from "@vykor/host-config";
import { MemoryManager } from "@vykor/memory";
import { SessionStore } from "@vykor/services";
import { startVykorServer } from "../../../packages/server/src/http/server.js";

const buildConvention = "This project uses pnpm for builds.";

function seedMemoryRun(storePath: string, cwd: string, scenario: "completed" | "failed" | "rewound") {
  const store = new SessionStore({ path: storePath });
  try {
    const sessionId = store.sessions.create({ cwd, model: "memory-test", metadata: { runtime: { model: "memory-test" } } }).id;
    const admit = (text: string, delivery: "queue" | "steer" = "queue") =>
      store.conversationTransactions.admitPrompt({
        sessionId, delivery, items: [{ type: "text", text }],
      });
    const prompt = admit(buildConvention);
    const runId = store.runs.createRun({ sessionId, inputId: prompt.id }).id;
    const addText = (role: "user" | "assistant", runId: string, text: string, inputId?: string) => {
      const messageId = store.conversations.createMessage({ sessionId, role, runId, inputId }).id;
      store.conversations.upsertMessagePart({ sessionId, messageId, type: "text", status: "completed", text });
    };
    const addMemoryWrite = () => {
      const messageId = store.conversations.createMessage({ sessionId, role: "assistant", runId }).id;
      store.conversations.upsertMessagePart({
        sessionId, messageId, type: "tool", status: "completed", toolUseId: "remember-write", toolName: "Remember",
        input: { scope: "project", content: "Build commands use pnpm." },
        output: { content: [{ type: "text", text: "Remembered this project information." }] },
        metadata: { modelGeneration: { generationId: "generation-1", attempt: 1, committed: true },
          toolFeedbackVersion: 1, executionState: "completed" },
      });
    };

    addText("user", runId, prompt.content, prompt.id);
    if (scenario !== "failed") addMemoryWrite();
    const steer = admit("Finish this same run.", "steer");
    addText("user", runId, steer.content, steer.id);
    if (scenario === "failed") addMemoryWrite();
    else addText("assistant", runId, "Done.");
    store.runs.updateRun(runId, { status: scenario === "failed" ? "failed" : "completed" });

    if (scenario === "rewound") {
      const laterPrompt = admit("This later turn will be removed.");
      const laterRunId = store.runs.createRun({ sessionId, inputId: laterPrompt.id }).id;
      addText("user", laterRunId, laterPrompt.content, laterPrompt.id);
      addText("assistant", laterRunId, "Later output.");
      store.runs.updateRun(laterRunId, { status: "completed" });
    }
    return { sessionId, runId };
  } finally {
    store.close();
  }
}

it.each(["completed", "failed", "rewound", "cleanup failed"] as const)("remembers from the retained transcript after restart (%s)", async (scenario) => {
  const cwd = mkdtempSync(join(tmpdir(), "vykor-cold-memory-"));
  vi.stubEnv("VYKOR_CONFIG_DIR", join(cwd, "config"));
  vi.stubEnv("VYKOR_DISABLE_MODELS_FETCH", "1");
  const token = "cold-memory-test";
  const storePath = join(cwd, "session.db");
  const settings = {
    model: "memory-test", apiFormat: "openai" as const, permission: { mode: "full_access" as const },
    maxTurns: 5, sandbox: { enabled: false }, plugins: { enabled: false },
    memory: { enabled: true, autoExtractEnabled: false },
  };
  let server: Awaited<ReturnType<typeof startVykorServer>> | undefined;
  let extractionCalls = 0;
  try {
    const cleanupFails = scenario === "cleanup failed";
    const { sessionId, runId } = seedMemoryRun(storePath, cwd, cleanupFails ? "failed" : scenario);
    server = await startVykorServer({
      host: "127.0.0.1", port: 0, token, storePath, settings, logger() {},
      async createAgent({ options }) {
        const agent = await createDefaultNodeAgent({
          ...options, settings,
          client: { async *streamMessage() {
            extractionCalls++;
            yield { type: "text_delta", delta: JSON.stringify({ memories: cleanupFails
              ? [{ title: "Build convention", body: buildConvention, scope: "project", evidence: buildConvention }]
              : [] }) };
            yield { type: "complete", stopReason: "end_turn" };
          } },
        });
        if (cleanupFails) {
          const close = agent.close.bind(agent);
          agent.close = async () => {
            await close();
            throw new Error("agent cleanup failed");
          };
        }
        return { agent, host: agent.host };
      },
    });
    const client = new VykorClient({ baseUrl: server.listen.url, token });
    if (scenario === "rewound") {
      const rewind = await client.sessions.rewind(sessionId, { count: 1 });
      expect(rewind.messages.every((message) => message.runId === undefined)).toBe(true);
      expect(server.server.store.runs.getRun(runId)?.status).toBe("completed");
    }
    const result = await client.sessions.remember(sessionId);
    if (cleanupFails) {
      expect(result).toMatchObject({ skipped: false, titles: ["Build convention"] });
      const memories = await new MemoryManager(100, getProjectMemoryDir(cwd)).getAll();
      expect(memories).toMatchObject([{ id: result.writtenIds[0], content: buildConvention }]);
    } else {
      expect(result).toMatchObject({ skipped: true, reason: scenario === "completed"
        ? "main conversation already wrote memory" : "no durable memories proposed" });
    }
    expect(extractionCalls).toBe(scenario === "completed" ? 0 : 1);
  } finally {
    await server?.server.close();
    vi.unstubAllEnvs();
    rmSync(cwd, { recursive: true, force: true });
  }
}, 20_000);
