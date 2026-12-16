import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { createWorkspaceBinding } from "@vykor/environment";
import { createExecutionEnvironment, resolveExecutionEnvironmentConfig } from "@vykor/sandbox";
import { McpClientManager, type McpServerConfig } from "../index.js";

const cwd = fileURLToPath(new URL("../../", import.meta.url));
const resource = { name: "document", uri: "fixture://document" };
const fixtureServer: McpServerConfig = {
  type: "stdio",
  command: process.execPath,
  args: ["-e", `
    const { Server } = require("@modelcontextprotocol/sdk/server/index.js");
    const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
    const { ListResourcesRequestSchema, ReadResourceRequestSchema } = require("@modelcontextprotocol/sdk/types.js");
    const server = new Server({ name: "fixture", version: "1.0.0" }, { capabilities: { resources: {} } });
    server.setRequestHandler(ListResourcesRequestSchema, () => ({ resources: [{ name: "document", uri: "fixture://document" }] }));
    server.setRequestHandler(ReadResourceRequestSchema, ({ params }) => {
      if (params.uri === "fixture://stop") process.exit(0);
      return { contents: [{ uri: params.uri, text: "document contents" }] };
    });
    server.connect(new StdioServerTransport());
  `],
};

it("reconnects a managed MCP server after correcting a missing executable", async () => {
  const settings = {
    model: "fixture",
    apiFormat: "openai" as const,
    maxTurns: 1,
    permission: { mode: "default" as const },
    sandbox: { enabled: false },
  };
  const environment = await createExecutionEnvironment({
    config: resolveExecutionEnvironmentConfig({ surface: "desktop_managed", settings, cwd }),
    settings,
    binding: createWorkspaceBinding({ kind: "local", hostRoot: cwd, executionRoot: cwd }),
    sessionId: "mcp-stdio-reconnect",
    userSkillsRoot: cwd,
  });
  const manager = new McpClientManager({ cwd, processExecutor: environment.process });
  try {
    await expect(manager.prepareConnection("fixture", {
      type: "stdio",
      command: join(cwd, "missing-mcp-executable"),
    }, AbortSignal.timeout(900))).rejects.toThrow();
    const corrected = await manager.connect("fixture", fixtureServer);
    expect(corrected.status, corrected.error?.message).toBe("connected");
    await expect(manager.readResource("fixture", resource.uri)).resolves.toBe("document contents");
  } finally {
    await manager.disconnectAll().finally(() => environment.release());
  }
});

it("withdraws a retained resource view when its original server exits", async () => {
  const manager = new McpClientManager({ cwd });
  let releaseRun = () => {};
  try {
    expect((await manager.connect("fixture", fixtureServer)).status).toBe("connected");
    const captured = manager.captureRunResources("fixture")!;
    releaseRun = manager.retainCurrentConnections();
    const replacement = await manager.prepareConnection("fixture", fixtureServer);
    const activation = manager.activatePreparedConnection(replacement, () => {});
    if (!activation.committed) throw activation.error;
    await activation.closePrevious();

    expect(captured.list()).toEqual([expect.objectContaining(resource)]);
    await expect(captured.read("fixture://stop")).rejects.toThrow();
    await vi.waitFor(() => expect(captured.list()).toEqual([]));
    await expect(captured.read(resource.uri)).rejects.toThrow(/changed or closed/);
    await expect(manager.readResource("fixture", resource.uri)).resolves.toBe("document contents");
  } finally {
    releaseRun();
    await manager.disconnectAll();
  }
});
