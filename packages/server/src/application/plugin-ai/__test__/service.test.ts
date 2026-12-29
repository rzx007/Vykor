import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PluginAI } from "../service.js";
import type { PluginTurn } from "../engine.js";
import type { Settings } from "@vykor/host-config";

const settings = { model: "base", permission: { mode: "default" } } as Settings;
const prompt = { input: "question", context: "incoming", thread: "chat-1" };
const reply = { text: "answer", inputTokens: 4, outputTokens: 2 };
const run = vi.fn(async (_request: PluginTurn) => reply);
let root: string;
const controller = () => new AbortController();
const start = () => new PluginAI({ settings: () => settings, run, project: () => undefined });
const call = (service: PluginAI, method = "ask", input: object = prompt, signal = controller().signal,
  owner = "installation", dailyTokens = 5000) =>
  service.invoke({ location: key => join(root, owner, key), system: "IM assistant", policy: {
    binding: "test", endpoints: {}, modelEnabled: true, assistantEnabled: true, dailyTokens,
  } }, method, input, signal);

beforeEach(async () => {
  run.mockReset();
  root = await mkdtemp(join(tmpdir(), "vykor-plugin-ai-"));
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

it("只在当前安装与 thread 延续历史，单次模型不读助手上下文，重置后重启仍为空", async () => {
  const ai = start();
  expect(await call(ai)).toBe("answer");
  await call(start());
  expect(run.mock.calls[1]![0].history).toEqual([
    { role: "user", content: expect.stringContaining("question") },
    { role: "assistant", content: "answer" },
  ]);
  await call(ai, "ask", { ...prompt, thread: "chat-2" });
  await call(ai, "ask", prompt, undefined, "other");
  await call(ai, "generate", { input: "draft", instruction: "polish" });
  for (const [turn] of run.mock.calls.slice(2)) expect(turn.history).toEqual([]);
  expect(run.mock.calls[0]![0].system).toContain("IM assistant");
  expect(run.mock.calls[0]![0].tools).toEqual([]);
  expect(run.mock.calls[4]![0].system).toBe("polish");
  expect(await call(ai, "reset", { thread: "chat-1" })).toBe(true);
  await call(start());
  expect(run.mock.calls.at(-1)![0].history).toEqual([]);
});

it("切换模型不传旧上下文，更改授权后重置也能清掉原线程", async () => {
  const ai = start();
  await call(ai);
  await call(new PluginAI({ settings: () => ({ ...settings, model: "other" }), run, project: () => undefined }));
  expect(run.mock.calls.at(-1)![0].history).toEqual([]);
  await call(ai);
  await call(ai, "reset", { thread: prompt.thread }, undefined, "installation", 1000);
  await call(start());
  expect(run.mock.calls.at(-1)![0].history).toEqual([]);
});

it("同一预算不能并发超领，取消后的迟到回复不写历史，已报告用量跨重启计入", async () => {
  const ai = start();
  const control = controller();
  let release!: () => void;
  run.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(reply); }));
  const pending = call(ai, "ask", prompt, control.signal);
  await vi.waitFor(() => expect(run).toHaveBeenCalled());
  await expect(call(ai)).rejects.toThrow();
  control.abort();
  release();
  await expect(pending).rejects.toThrow();
  await expect(call(start(), "ask", prompt, undefined, "installation", 6)).rejects.toThrow();
  await call(ai);
  expect(run.mock.calls[1]![0].history).toEqual([]);
});

it("无效线程、无有效模型、失败的模型请求不生成对话", async () => {
  const ai = start();
  await expect(call(ai, "ask", { ...prompt, thread: "" })).rejects.toThrow();
  await expect(call(new PluginAI({ settings: () => undefined, run, project: () => undefined }))).rejects.toThrow();
  expect(run).not.toHaveBeenCalled();
  run.mockRejectedValueOnce(new Error("sensitive provider error"));
  await expect(call(ai)).rejects.toThrow();
  await call(ai);
  expect(run.mock.calls.at(-1)![0].history).toEqual([]);
});
