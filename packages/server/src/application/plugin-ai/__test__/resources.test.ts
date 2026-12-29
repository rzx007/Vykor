import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { afterEach, beforeEach, it, expect, vi } from "vitest";
import { getProjectMemoryDir, getSkillsDir, type Settings } from "@vykor/host-config";
import { MemoryManager } from "@vykor/memory";
import { McpClientManager } from "@vykor/mcp";
import { assistantResources, discoverMethods } from "../resources.js";
import { aiRequest, fingerprint, type AIPolicy } from "../policy.js";
let root: string;
const settings = { permission: { mode: "default" }, memory: { enabled: true } } as Settings;
const policy = { binding: "test", modelEnabled: true, assistantEnabled: true, endpoints: {} };
const controller = new AbortController();
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "vykor-resources-"));
  vi.stubEnv("VYKOR_CONFIG_DIR", root);
});
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); await rm(root, {recursive:true, force:true}); });

it("只从绑定项目和指定技能读取知识，不能从声明添加权限", async () => {
  const path = join(root, "project");
  await new MemoryManager(1000, getProjectMemoryDir(path)).add("Project bluebird facts", []);
  await mkdir(join(getSkillsDir(), "style"), { recursive: true });
  await writeFile(join(getSkillsDir(), "style", "SKILL.md"), "---\nname: style\ndescription: Helpful text\n---\nUse short sentences.");
  const project = (id: string) => id === "one" ? { path } : undefined;
  const load = (config: Partial<AIPolicy>) => assistantResources({ ...policy, ...config }, settings,
    project, "bluebird", controller.signal);
  const blank = await load({});
  expect(blank.system).toBe("");
  expect(blank.tools).toEqual([]);
  expect(() => aiRequest.parse({ pluginId: "example.ai", revision: "f".repeat(64),
    settings: { modelEnabled: true, assistantEnabled: true, cwd: path, tools: ["Bash"] } })).toThrow();
  const chosen = await load({ projects: [{ projectId: "one", memory: true }], skills: ["style"], tools: ["CurrentTime"] });
  expect(chosen.system).toContain("bluebird");
  expect(chosen.system).toContain("Use short sentences.");
  expect(chosen.tools.map(tool => tool.name)).toEqual(["CurrentTime"]);
  await chosen.close();
  await expect(load({projects:[{projectId:"missing", memory:true}]})).rejects.toThrow();
});

it("项目明确批准的工具仍需通过用户的工具白名单和禁用列表", async () => {
  const select = async (allowedTools: string[], deniedTools: string[] = []) => {
    const resources = await assistantResources({ ...policy, tools: ["CurrentTime"] },
      { ...settings, permission: { mode: "default", allowedTools, deniedTools } },
      () => undefined, "query", controller.signal);
    return resources.tools.map(tool => tool.name);
  };
  expect(await select(["CurrentTime"], ["CurrentTime"])).toEqual([]);
  expect(await select(["Read"])).toEqual([]);
  expect(await select([])).toEqual(["CurrentTime"]);
  expect(await select(["*"])).toEqual([]);
});

it("只加载绑定地址与批准的只读 MCP 方法，失败与结束都清理连接", async () => {
  const url = "http://127.0.0.1:45678/mcp";
  const config = { ...settings, mcpServers: { calendar: { type: "http" as const, url } } };
  const load = (methods: string[], target = url) => assistantResources({
    ...policy, endpoints: { calendar: fingerprint(target) }, mcp: [{server:"calendar", methods}],
  }, config, () => undefined, "input", controller.signal);
  const connect = vi.spyOn(McpClientManager.prototype, "connect").mockResolvedValue({ status:"connected" } as never);
  const close = vi.spyOn(McpClientManager.prototype, "disconnectAll").mockResolvedValue();
  vi.spyOn(McpClientManager.prototype, "getAsToolDefinitions").mockReturnValue([
    {name:"mcp__calendar__read", annotations:{readOnlyHint:true}},
    {name:"mcp__calendar__other", annotations:{readOnlyHint:true}},
    {name:"mcp__calendar__write", annotations:{readOnlyHint:false}},
    {name:"mcp__calendar__hidden", annotations:{readOnlyHint:true}, ui:{visibility:["app"]}},
  ] as never);
  await expect(load(["read"], url+"-changed")).rejects.toThrow();
  expect(connect).not.toHaveBeenCalled();
  for (const name of ["write","hidden"]) await expect(load([name])).rejects.toThrow();
  const selected = await load(["read"]);
  expect(selected.tools.map(t => t.name)).toEqual(["mcp__calendar__read"]);
  await selected.close();
  expect(close.mock.calls.length).toBeGreaterThanOrEqual(3);
});

async function listen(server: ReturnType<typeof createServer>) {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing loopback address");
  return "http://127.0.0.1:" + address.port + "/mcp";
}

it.each(["http", "sse"] as const)("受保护的 %s 发现拒绝跨源重定向，不转发自定义请求头", async type => {
  const forwarded: unknown[] = [];
  const target = createServer((req, res) => {
    forwarded.push(req.headers["x-test-key"]);
    res.writeHead(403).end();
  });
  const location = await listen(target);
  const redirect = createServer((_req, res) => res.writeHead(307, { location }).end());
  try {
    const url = await listen(redirect);
    const config = { ...settings, mcpServers: { test: { type, url, headers: { "x-test-key": "local-fixture" } } } };
    await expect(discoverMethods(config, "test", fingerprint(url), AbortSignal.timeout(3000))).rejects.toThrow();
    expect(forwarded).toEqual([]);
  } finally {
    for (const server of [redirect, target]) {
      server.close();
      server.closeAllConnections();
    }
  }
});

it.each(["http", "sse"] as const)("取消 %s 方法发现时断开未完成的握手，重试不积累连接", async type => {
  let requests = 0, active = 0;
  const server = createServer((req, res) => {
    requests++;
    active++;
    req.resume();
    res.once("close", () => { active--; });
    // Deliberately never reply to the HTTP initialize request or SSE handshake.
  });
  try {
    const url = await listen(server);
    const config = { ...settings, mcpServers: { slow: { type, url } } };
    for (let i = 1; i <= 2; i++) {
      const lifetime = new AbortController();
      const result = discoverMethods(config, "slow", fingerprint(url), lifetime.signal).then(() => "ok", () => "cancelled");
      await vi.waitFor(() => expect(requests).toBe(i));
      lifetime.abort();
      await vi.waitFor(() => expect(active).toBe(0));
      expect(await result).toBe("cancelled");
    }
  } finally {
    server.close();
    server.closeAllConnections();
  }
}, 10000);
