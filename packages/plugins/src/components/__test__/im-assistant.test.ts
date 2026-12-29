import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { requestedPluginPermissions } from "../../installation/installer.js";
import { validateNativePlugin } from "../../manifest/validate.js";
import { createConversationController } from "../../../../../examples/plugins/im-assistant/ui/conversation.mjs";

const fixture = fileURLToPath(new URL("../../../../../examples/plugins/im-assistant", import.meta.url));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

describe("im-assistant v3 example", () => {
  it("validates the offline main page, assistant definition, and optional AI permissions", async () => {
    const result = await validateNativePlugin(fixture, { allowKernel: true });
    expect(result.status).toBe("valid");
    expect(result.plugin?.desktop?.contributions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "assistant", placement: "main.page", navigation: expect.any(Object) }),
    ]));
    expect(result.plugin?.kernel?.views.assistant.inject.model.methods.generate).toBeDefined();
    expect(result.plugin?.kernel?.views.assistant.inject.assistant.methods.ask).toBeDefined();
    expect(result.plugin?.kernel?.assistant).toEqual(expect.objectContaining({
      description: expect.stringContaining("只根据用户提供"),
      systemPrompt: expect.stringContaining("不主动联系任何人"),
    }));
    expect(requestedPluginPermissions(result.plugin!.manifest)).toEqual([
      "ai:assistant?", "ai:model?", "desktop:render",
    ]);
    const html = await readFile(new URL("../../../../../examples/plugins/im-assistant/ui/assistant.html", import.meta.url), "utf8");
    expect(html).not.toMatch(/<script[^>]+src=|fetch\s*\(/i);
    expect(html).toContain("createConversationController");
  });

  it("passes thread context separately from the new input and keeps model suggestions manual", async () => {
    const askCalls: unknown[] = [];
    const generateCalls: unknown[] = [];
    const controller = createConversationController({
      assistant: {
        ask: async (params: unknown, options: unknown) => { askCalls.push({ params, options }); return "analysis"; },
        reset: async () => true,
      },
      model: {
        generate: async (params: unknown, options: unknown) => { generateCalls.push({ params, options }); return "polished draft"; },
      },
    });
    const firstId = controller.getSnapshot().activeId;
    await expect(controller.ask("First question")).resolves.toEqual({ status: "done" });
    await expect(controller.ask("Second question", "New chat excerpt")).resolves.toEqual({ status: "done" });
    expect(askCalls[1]).toEqual({
      params: { thread: firstId, context: "New chat excerpt", input: "Second question" },
      options: { signal: expect.any(AbortSignal) },
    });
    const before = controller.getSnapshot().threads[0]?.messages;
    await expect(controller.polish("Please answer tomorrow")).resolves.toEqual({ status: "done", text: "polished draft" });
    expect(generateCalls[0]).toMatchObject({
      params: { instruction: expect.stringContaining("润色"), input: "Please answer tomorrow" },
      options: { signal: expect.any(AbortSignal) },
    });
    expect(controller.getSnapshot().threads[0]?.messages).toEqual(before);
  });

  it("drops late assistant and model results after cancel or switching chats", async () => {
    const ask = deferred<string>();
    const generate = deferred<string>();
    const controller = createConversationController({
      assistant: { ask: () => ask.promise, reset: async () => true },
      model: { generate: () => generate.promise },
    });
    const oldId = controller.getSnapshot().activeId;
    const pendingAsk = controller.ask("Do not write this late reply");
    const newId = controller.addThread();
    ask.resolve("late reply");
    await expect(pendingAsk).resolves.toEqual({ status: "cancelled" });
    expect(controller.getSnapshot().activeId).toBe(newId);
    expect(controller.getSnapshot().threads.find(thread => thread.id === oldId)?.messages).toEqual([]);
    expect(controller.getSnapshot().threads.find(thread => thread.id === newId)?.messages).toEqual([]);

    const pendingPolish = controller.polish("draft");
    controller.cancel();
    generate.resolve("late suggestion");
    await expect(pendingPolish).resolves.toEqual({ status: "cancelled" });
    expect(controller.getSnapshot().threads.find(thread => thread.id === newId)?.messages).toEqual([]);
  });

  it("keeps an old ask from restoring messages after the assistant is cleared", async () => {
    const ask = deferred<string>();
    const reset = deferred<boolean>();
    const resetThreads: string[] = [];
    const controller = createConversationController({
      assistant: {
        ask: () => ask.promise,
        reset: async ({ thread }: { thread: string }) => { resetThreads.push(thread); return reset.promise; },
      },
    });
    const thread = controller.getSnapshot().activeId;
    const pendingAsk = controller.ask("clear this conversation");
    const pendingReset = controller.clearAssistant();
    expect(controller.getSnapshot().threads[0]?.messages).toEqual([]);
    expect(resetThreads).toEqual([thread]);
    ask.resolve("late answer");
    reset.resolve(true);
    await expect(pendingAsk).resolves.toEqual({ status: "cancelled" });
    await expect(pendingReset).resolves.toEqual({ status: "done" });
    expect(controller.getSnapshot().threads[0]?.messages).toEqual([]);
  });

  it("keeps failures out of history and finishes an accepted reset on the original thread", async () => {
    const reset = deferred<boolean>();
    let first = true;
    const controller = createConversationController({ assistant: {
      ask: async () => {
        if (first) { first = false; throw new Error("offline"); }
        return "answer";
      },
      reset: () => reset.promise,
    } });
    await expect(controller.ask("retry")).resolves.toMatchObject({ status: "failed" });
    await controller.ask("retry");
    expect(controller.getSnapshot().threads[0]?.messages).toHaveLength(2);
    const clearing = controller.clearAssistant();
    const next = controller.addThread();
    controller.cancel();
    reset.resolve(true);
    await expect(clearing).resolves.toEqual({ status: "done" });
    expect(controller.getSnapshot().activeId).toBe(next);
    expect(controller.getSnapshot().threads[0]?.messages).toEqual([]);
  });

  it("keeps the transcript visible when the server could not reset it", async () => {
    const controller = createConversationController({ assistant: { ask: async () => "ok", reset: async () => false } });
    await controller.ask("question");
    await expect(controller.clearAssistant()).resolves.toMatchObject({ status: "failed" });
    expect(controller.getSnapshot().threads[0]?.messages).toHaveLength(2);
  });

  it("does not offer disabled optional services as available", async () => {
    const controller = createConversationController({});
    await expect(controller.ask("question")).resolves.toEqual({ status: "unavailable" });
    await expect(controller.polish("draft")).resolves.toEqual({ status: "unavailable" });
    expect(controller.getSnapshot().threads[0]?.messages).toEqual([]);
  });
});
