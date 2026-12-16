import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { StreamingMessageClient } from "@vykor/agent-contracts";
import { createDefaultNodeAgent } from "@vykor/agent-runtime";
import { SessionStore } from "@vykor/services";
import { DaemonApplication } from "../../../daemon-application.js";

it.each([
  { delivery: "queue", legacyHost: false, description: "a queued Skill from the captured view after an on-disk replacement" },
  { delivery: "steer", legacyHost: false, description: "a steered Skill from the captured view after an on-disk replacement" },
  { delivery: "steer", legacyHost: true, description: "a steered local Skill in a host without capability registration" },
] as const)("loads $description", async ({ delivery, legacyHost }) => {
  const directory = mkdtempSync(join(process.cwd(), ".test-structured-skill-scope-"));
  const skills = join(directory, ".agents", "skills");
  mkdirSync(join(skills, "original"), { recursive: true });
  mkdirSync(join(skills, "replacement"));
  const original = join(skills, "original", "SKILL.md");
  const replacement = join(skills, "replacement", "SKILL.md");
  const name = "scope-fixture";
  const header = `---\nname: ${name}\ndescription: Test Skill in the current scope\n---\n`;
  writeFileSync(original, `${header}Captured Skill contents.`);

  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const registering = Promise.withResolvers<void>();
  const register = Promise.withResolvers<void>();
  const captureReleased = Promise.withResolvers<void>();
  const finishRelease = Promise.withResolvers<void>();
  const callId = "captured-skill";
  let modelCalls = 0;
  const client: StreamingMessageClient = {
    async *streamMessage({ messages }) {
      if (++modelCalls === 1) {
        started.resolve();
        await resume.promise;
      }
      const skillRequested = messages.some((message) => message.type === "user"
        && typeof message.content === "string" && message.content.includes(`(path: ${original})`));
      const skillLoaded = messages.some((message) => message.type === "tool_result" && message.toolUseId === callId);
      if (skillRequested && !skillLoaded) {
        yield { type: "tool_use_start", toolUse: {
          type: "tool_use", id: callId, name: "Skill", input: { name, path: original },
        } };
        yield { type: "complete", stopReason: "tool_use" };
        return;
      }
      yield { type: "text_delta", delta: "Done." };
      yield { type: "complete", stopReason: "end_turn" };
    },
  };
  const store = new SessionStore({ path: join(directory, "sessions.db") });
  const app = new DaemonApplication({
    store,
    log: () => {},
    settings: {
      model: "offline", apiFormat: "openai", maxTurns: 5,
      permission: { mode: "full_access" }, sandbox: { enabled: false },
      plugins: { enabled: false }, memory: { enabled: false },
    },
    createAgent: async ({ options }) => {
      const agent = await createDefaultNodeAgent({ ...options, client,
        onRunCapabilities: legacyHost ? undefined : async (snapshot) => {
          registering.resolve();
          await register.promise;
          const release = await options.onRunCapabilities?.(snapshot);
          if (delivery === "queue") return release;
          return async () => {
            await release?.();
            captureReleased.resolve();
            await finishRelease.promise;
          };
        },
      });
      return { agent, host: agent.host };
    },
  });

  try {
    await app.ready();
    const session = app.commands.createSession({ cwd: directory, model: "offline" });
    const initial = await app.interactions.admitPrompt(session.id, { content: "Start a session." });
    if (delivery === "steer" && !legacyHost) {
      await registering.promise;
      expect(store.runs.getRun(initial.run!.id)?.status).toBe("running");
      const pendingId = "skill-before-capture";
      await expect(app.interactions.admitPrompt(session.id, {
        id: pendingId, delivery: "steer", expectedActiveRunId: initial.run!.id,
        items: [{ type: "skill", name, path: original, source: "project" }],
      })).rejects.toMatchObject({ status: 409, message: "session_input_skill_catalog_unavailable" });
      expect(store.conversations.getInput(pendingId)).toBeUndefined();
    }
    register.resolve();
    await started.promise;
    if (delivery === "queue") {
      resume.resolve();
      await app.runControl.awaitRun(session.id, initial.run!.id);
    }

    if (!legacyHost) {
      renameSync(original, replacement);
      writeFileSync(replacement, `${header}Replacement Skill contents.`);
    }
    const inputId = "select-captured-skill";
    const submitted = app.interactions.admitPrompt(session.id, {
      id: inputId, delivery,
      items: [{ type: "skill", name, path: original, source: "project" }],
      ...(delivery === "steer" ? { expectedActiveRunId: initial.run!.id } : {}),
    });
    if (delivery === "steer") {
      let rejected = false;
      void submitted.catch(() => { rejected = true; });
      await vi.waitFor(() => expect(rejected || store.conversations.getInput(inputId)).toBeTruthy());
      resume.resolve();
    }
    const { run } = await submitted;
    if (delivery === "steer") expect(run?.id).toBe(initial.run!.id);
    if (delivery === "steer" && !legacyHost) {
      await captureReleased.promise;
      expect(store.runs.getRun(run!.id)?.status).toBe("running");
      const releasedId = "skill-after-capture-release";
      await expect(app.interactions.admitPrompt(session.id, {
        id: releasedId, delivery: "steer", expectedActiveRunId: run!.id,
        items: [{ type: "skill", name, path: replacement, source: "project" }],
      })).rejects.toMatchObject({ status: 409, message: "session_input_skill_catalog_unavailable" });
      expect(store.conversations.getInput(releasedId)).toBeUndefined();
    }
    finishRelease.resolve();
    await expect(app.runControl.awaitRun(session.id, run!.id)).resolves.toMatchObject({ status: "completed" });
    const result = store.conversations.listMessageParts(session.id).find(part => part.toolUseId === callId);
    expect(result).toMatchObject({ type: "tool", toolName: "Skill", status: "completed" });
    expect(JSON.stringify(result?.output)).toContain("Captured Skill contents.");
    expect(JSON.stringify(result?.output)).not.toContain("Replacement Skill contents.");
  } finally {
    finishRelease.resolve();
    register.resolve();
    resume.resolve();
    await app.close();
    store.close();
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
