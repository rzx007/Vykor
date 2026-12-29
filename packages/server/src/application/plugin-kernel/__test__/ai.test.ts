import { prepareInstall } from "./helpers.js";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PluginAISettings } from "@vykor/plugin-contracts/desktop";
import { createServer } from "node:http";
import { expect, it, vi } from "vitest";
import { useDaemon, app, boot, dir, host, install as installLocal, plugins, sample, settings } from "./helpers.js";

useDaemon();
const id = "example.ai";
const both = { modelEnabled: true, assistantEnabled: true };
async function authorize(settings: PluginAISettings = both) {
  const snapshot = await host.manageAI({ pluginId: id });
  return host.manageAI({ pluginId: id, revision: snapshot.revision, settings });
}
const needs = {
  polish: "vykor.model@1?",
  assistant: "vykor.assistant@1?",
};
const run = vi.fn(async (_turn: import("../../plugin-ai/engine.js").PluginTurn) =>
  ({ text: "answer", inputTokens: 3, outputTokens: 2 }));
const view = { slot: "main.page", title: "IM", entry: "./index.html", inject: needs,
  navigation: { position: "sidebar", icon: "panels-top-left" } };
async function local() {
  const sourcePath = join(dir, "page");
  await mkdir(join(sourcePath, ".vykor-plugin"), { recursive: true });
  await writeFile(join(sourcePath, ".vykor-plugin/plugin.json"), JSON.stringify({
    schemaVersion: 3, id, name: "IM", version: "1.0.0", views: { chat: view },
  }));
  await writeFile(join(sourcePath, "index.html"), "IM");
  await writeFile(join(sourcePath, "assistant.md"), "---\nname: helper\ndescription: Private helper\n---\nBe kind.");
  return sourcePath;
}
async function prepare(sourcePath: string) {
  run.mockClear();
  const input = { cwd: dir, sourcePath };
  const preview = await plugins.previewLocal!(input);
  const digest = preview.sourceDigest;
  const install = (approvedPermissions = preview.requestedPermissions) => plugins.installLocal!(
    { ...input, expectedSourceDigest: digest, scope: "user", approvedPermissions, beforePublish: prepareInstall });
  await app.close();
  await boot({ runAI: run, collaboration: false });
  return { install, doc: { pluginId: id, packageDigest: digest, targetId: "chat", alias: "assistant", window: "local" } };
}

it("本地页面只用实际授权的 AI 依赖，不借用会话权限，降权中止在途调用", async () => {
  const { install, doc } = await prepare(await local());
  await install(["desktop:render"]);
  expect(() => host.connectPageAI(doc)).toThrow("forbidden");
  expect((await host.manageAI({ pluginId: id })).settings).toMatchObject({ modelEnabled: false, assistantEnabled: false });
  await authorize();
  expect(() => host.connectPageAI({ ...doc, packageDigest: "wrong" })).toThrow();
  expect(() => host.connectPageAI({ ...doc, targetId: "other" })).toThrow();
  const catalog = await plugins.desktopCatalog!(host.pageAI);
  expect(catalog.contributions[0]?.pageAI).toEqual({ polish: ["generate"], assistant: ["ask", "reset"] });
  const page = host.connectPageAI(doc);
  const ask = { thread: "group", context: "message", input: "help" };
  await expect(page.call("ask", ask)).resolves.toBe("answer");
  expect(run.mock.calls[0]![0].system).toContain("Be kind.");
  await expect(page.call("generate", ask)).rejects.toThrow();
  await expect(page.call("ask", { ...ask, model: "steal" })).rejects.toThrow();
  const model = host.connectPageAI({ ...doc, alias: "polish" });
  await expect(model.call("generate", { instruction: "fix", input: "draft" })).resolves.toBe("answer");
  expect(run.mock.calls.at(-1)![0].history).toEqual([]);
  run.mockImplementationOnce(turn => new Promise((_, reject) =>
    turn.signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true })));
  const pending = expect(page.call("ask", ask)).rejects.toThrow();
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(3));
  await authorize({ modelEnabled: false, assistantEnabled: false });
  await pending;
  expect(page.signal.aborted).toBe(true);
  expect(model.signal.aborted).toBe(true);
  expect(() => host.connectPageAI(doc)).toThrow();
  expect((await plugins.desktopCatalog!(host.pageAI)).contributions[0]?.pageAI).toBeUndefined();
}, 60000);

it("后台经真实进程使用同一模型服务，撤权后不能继续调用", async () => {
  const source = await sample(id, { inject: needs, provides: { demo: { contract: "example.demo@1", schema: "./entry.json" } } },
    'export function activate(ctx) { ctx.provide("demo", { has: async ({message}) => (await ctx.deps.polish.generate({instruction:"polish",input:message})) === "answer" }); }');
  const { install } = await prepare(source);
  await install();
  expect(() => host.open(id, "polish", "demo")).toThrow();
  await authorize({ ...both, background: true });
  const client = host.open(id, "polish", "demo");
  await expect(client.methods.has!({ message: "hello" })).resolves.toBe(true);
  expect(run).toHaveBeenCalledOnce();
  await host.revoke(id, "polish");
  await expect(client.methods.has!({ message: "again" })).rejects.toThrow();
  expect(run).toHaveBeenCalledOnce();
  client.close();
}, 60000);

it("更长的 AI 响应不套用普通十秒超时，撤权后重启仍不能重连", async () => {
  const { install, doc } = await prepare(await local());
  await install();
  await authorize();
  const page = host.connectPageAI(doc);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const call = page.call("ask", { thread: "id", context: "", input: "slow" });
    vi.advanceTimersByTime(11000);
    await expect(call).resolves.toBe("answer");
  } finally { vi.useRealTimers(); }
  await host.revoke(id, doc.alias, doc.targetId);
  await app.close();
  await boot({ runAI: run });
  expect(() => host.connectPageAI(doc)).toThrow();
}, 60000);

it("宿主自动绑定安装与账号，重启恢复；包变化后失效且拒绝旧表单", async () => {
  const source = await local();
  const { install, doc } = await prepare(source);
  await install();
  expect(() => host.connectPageAI(doc)).toThrow();
  const current = await authorize({ ...both, modelEnabled: false, dailyTokens: 1234 });
  expect(current.settings.dailyTokens).toBe(1234);
  await app.close();
  await boot({ account: "other", runAI: run });
  expect(() => host.connectPageAI(doc)).toThrow();
  expect((await host.manageAI({ pluginId: id })).settings.assistantEnabled).toBe(false);
  await app.close();
  await boot({ runAI: run });
  expect((await host.manageAI({ pluginId: id })).settings.assistantEnabled).toBe(true);
  const page = host.connectPageAI(doc);
  expect(() => host.connectPageAI({ ...doc, alias: "polish" })).toThrow();
  await writeFile(join(source, "assistant.md"), "New helper");
  await installLocal(source);
  expect(page.signal.aborted).toBe(true);
  const refreshed = await host.manageAI({ pluginId: id });
  expect(refreshed.settings.assistantEnabled).toBe(false);
  await expect(host.manageAI({ pluginId: id, revision: current.revision, settings: both })).rejects.toThrow();
  expect((await plugins.desktopCatalog!(host.pageAI)).contributions[0]?.pageAI).toBeUndefined();
  expect(run).not.toHaveBeenCalled();
}, 60000);

it("资源与预算变更主动撤销旧连接，拒绝未声明的后台和不存在的资源", async () => {
  const { install, doc } = await prepare(await local());
  await install();
  await authorize();
  const page = host.connectPageAI(doc);
  await expect(authorize({ ...both, background: true })).rejects.toThrow();
  await expect(authorize({ ...both, model: "unregistered" })).rejects.toThrow();
  await expect(authorize({ ...both, projects: [{ projectId: "other", memory: true }] })).rejects.toThrow();
  expect(page.signal.aborted).toBe(false);
  await authorize({ ...both, dailyTokens: 42, tools: ["CurrentTime"] });
  expect(page.signal.aborted).toBe(true);
  await host.connectPageAI(doc).call("ask", { thread: "one", context: "", input: "question" });
  expect(run.mock.calls.at(-1)![0].maxTokens).toBe(42);
  expect(run.mock.calls.at(-1)![0].tools.map(t => t.name)).toEqual(["CurrentTime"]);
}, 60000);

it("声明必需 AI 的运行中后台升级后等待重新授权，不回滚或禁用新包", async () => {
  const code = 'export function activate(ctx) { ctx.provide("demo", { has: async () => true }); }';
  const source = await sample(id, { inject: { polish: "vykor.model@1" },
    provides: { demo: { contract: "example.demo@1", schema: "./entry.json" } } }, code);
  const { install } = await prepare(source);
  await install();
  const allow = { modelEnabled: true, assistantEnabled: false, background: true };
  await authorize(allow);
  const client = host.open(id, "polish", "demo");
  await expect(client.methods.has!({ message: "before" })).resolves.toBe(true);
  await writeFile(join(source, "service.mjs"), code + "\n// update");
  await installLocal(source);
  expect(() => host.open(id, "polish", "demo")).toThrow();
  expect((await host.manageAI({ pluginId: id })).settings.modelEnabled).toBe(false);
  await authorize(allow);
  const next = host.open(id, "polish", "demo");
  await expect(next.methods.has!({ message: "after" })).resolves.toBe(true);
  next.close();
  client.close();
}, 60000);

it("并发保存只允许一个版本提交，撤权后显式保存可以重新授权", async () => {
  const { install, doc } = await prepare(await local());
  await install();
  const { revision } = await host.manageAI({ pluginId: id });
  const results = await Promise.allSettled([10, 20].map(dailyTokens =>
    host.manageAI({ pluginId: id, revision, settings: { ...both, dailyTokens } })));
  expect(results.map(r => r.status).sort()).toEqual(["fulfilled", "rejected"]);
  await host.revoke(id, doc.alias, doc.targetId);
  expect(() => host.connectPageAI(doc)).toThrow();
  await authorize();
  host.connectPageAI(doc).close();
}, 60000);

it("仅按需发现可信只读方法，拒绝替换地址及过期表单，不向页面提供密钥", async () => {
  const { install, doc } = await prepare(await local());
  await install();
  const requests: string[] = [];
  const server = createServer(async (req, res) => {
    if (req.method !== "POST") return res.writeHead(405).end();
    let body = "";
    for await (const chunk of req) body += chunk;
    const { id, method, params } = JSON.parse(body);
    requests.push(method);
    if (id === undefined) return res.writeHead(202).end();
    const inputSchema = { type: "object", properties: {} };
    const result = method === "initialize" ? {
      protocolVersion: params.protocolVersion, serverInfo: { name: "fixture", version: "1" },
      capabilities: { tools: {}, resources: {} },
    } : method === "tools/list" ? { tools: [
      { name: "list", inputSchema, annotations: { readOnlyHint: true } },
      { name: "delete", inputSchema, annotations: { readOnlyHint: true, destructiveHint: true } },
    ] } : method === "tools/call" ? { content: [{ type: "text", text: "fixture-" + params.name }] } : { resources: [] };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing loopback address");
  const config = { type: "http", url: "http://127.0.0.1:" + address.port + "/mcp", headers: { test: "private-test-key" } };
  Object.assign(settings, { mcpServers: { calendar: config, local: { type: "stdio" } } });
  try {
    const open = await host.manageAI({ pluginId: id });
    expect(open.mcp).toEqual([{ server: "calendar", methods: [] }]);
    expect(requests).toEqual([]);
    const { revision } = open;
    const found = await host.manageAI({ pluginId: id, revision, discover: "calendar" });
    expect(found.mcp[0]?.methods).toEqual(["list"]);
    expect(JSON.stringify(found)).not.toMatch(/127\.0|private-test-key/);
    expect(requests).toContain("tools/list");
    await expect(authorize({ ...both, mcp: [{ server: "calendar", methods: ["delete"] }] })).rejects.toThrow();
    const saved = await authorize({ ...both, mcp: found.mcp });
    const page = host.connectPageAI(doc);
    const ask = { input: "question", context: "", thread: "demo" };
    run.mockImplementationOnce(async turn => {
      expect(turn.tools.map(t => t.name)).toEqual(["mcp__calendar__list"]);
      const list = turn.tools[0]!;
      const response = await list.execute({}, { abortSignal: turn.signal } as Parameters<typeof list.execute>[1]);
      expect(response.content).toContainEqual({ type: "text", text: "fixture-list" });
      return { text: "listed", inputTokens: 1, outputTokens: 1 };
    });
    await expect(page.call("ask", ask)).resolves.toBe("listed");
    expect(requests).toContain("tools/call");
    config.url += "-changed";
    requests.length = 0;
    await expect(page.call("ask", ask)).rejects.toThrow();
    await expect(host.manageAI({ pluginId: id, revision: saved.revision, settings: saved.settings })).rejects.toThrow();
    expect((await host.manageAI({ pluginId: id })).settings.mcp).toEqual([]);
    expect(requests).toEqual([]);
    await authorize({ modelEnabled: false, assistantEnabled: false });
    expect(page.signal.aborted).toBe(true);
  } finally {
    Reflect.deleteProperty(settings, "mcpServers");
    server.close();
    server.closeAllConnections();
  }
}, 60000);
