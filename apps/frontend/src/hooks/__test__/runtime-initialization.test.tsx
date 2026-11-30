import { afterEach, expect, test } from "bun:test";
import { testRender } from "@opentui/react/test-utils";
import { CURRENT_PROTOCOL_VERSION } from "@rzx/client";
import { act } from "react";
import type { TuiSessionController } from "../sessionController";
import { useServerSync } from "../useServerSync";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

test.each([
  { status: 200, pluginsEnabled: true, resumed: undefined },
  { status: 200, pluginsEnabled: false, resumed: "no-plugins" },
  { status: 404, pluginsEnabled: true, resumed: undefined },
])("initializes TUI with HTTP $status and pluginsEnabled=$pluginsEnabled", async ({ status, pluginsEnabled, resumed }) => {
  const calls: string[] = [];
  const errors: string[] = [];
  const cwd = process.cwd();
  const session = {
    id: "no-plugins", title: "Previous session", cwd, model: "fixture",
    status: "idle", createdAt: 1, updatedAt: 1,
    metadata: { runtime: { model: "fixture", pluginsEnabled: false } },
  };
  globalThis.fetch = (async (input, init) => {
    const { pathname } = new URL(String(input));
    calls.push(`${init?.method ?? "GET"} ${pathname}`);
    if (pathname === "/health") return Response.json({ ok: true });
    if (pathname === "/capabilities") return Response.json({
      serverVersion: "test", protocol: { version: CURRENT_PROTOCOL_VERSION }, features: {},
    });
    if (pathname === "/runtime/defaults") {
      return status === 404
        ? new Response("404 Not Found", { status })
        : Response.json({
          model: "fixture", modelDisabled: false, approvalMode: "ask", workMode: "execute", showReasoning: false, pluginsEnabled,
        });
    }
    if (pathname === "/commands") return Response.json({ commands: [] });
    if (pathname === "/sessions" && init?.method === "GET") return Response.json({ sessions: [session] });
    if (pathname === "/sessions/no-plugins") return Response.json({ session });
    if (pathname === "/sessions/no-plugins/state") {
      return Response.json({
        cursor: 0, session, inputs: [], messages: [], parts: [], runs: [], attempts: [], tasks: [], permissions: [],
      });
    }
    if (pathname === "/sessions/no-plugins/mcp") return Response.json({ servers: [] });
    if (pathname === "/jobs") return Response.json({ jobs: [], errors: [] });
    if (pathname === "/events/stream") {
      return new Response(": connected\n\n", { headers: { "content-type": "text/event-stream" } });
    }
    if (pathname === "/settings") return Response.json({ settings: { model: "fixture" } });
    return new Response("unexpected request", { status: 500 });
  }) as typeof fetch;
  let controller: TuiSessionController | undefined;
  function Harness() {
    controller = useServerSync({
      daemon: { url: "http://daemon.test", cwd },
      ...(status === 404 ? { initial_prompt: "Do not send before initialization" } : {}),
    }, (error) => errors.push(error));
    return <box />;
  }
  const { renderer, renderOnce } = await testRender(<Harness />, { width: 80, height: 24 });
  try {
    for (let i = 0; i < 20 && !controller?.ready; i++) {
      await act(async () => {
        await renderOnce();
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
    }
    expect(controller?.ready).toBe(true);
    expect(controller?.status.session_id).toBe(resumed);
    expect(calls.filter((call) => call.startsWith("POST ") || call === "GET /settings")).toEqual([]);
    expect(errors).toEqual(status === 404 ? [expect.stringContaining("404")] : []);
  } finally {
    renderer.destroy();
  }
});
