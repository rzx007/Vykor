import { expect, it } from "vitest";
import { CURRENT_PROTOCOL_VERSION, VykorClient } from "../../../index.js";

it("reads defaults and the command catalog for the server-side directory", async () => {
  const calls: string[] = [];
  const signal = new AbortController().signal;
  const entry = { name: "/sample", kind: "template", skillName: "sample", path: "/skills/sample/SKILL.md" };
  const defaults = { model: "fixture", modelDisabled: false, approvalMode: "ask", workMode: "execute", showReasoning: true, pluginsEnabled: true };
  const client = new VykorClient({ baseUrl: "http://daemon.test", fetch: async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/capabilities") return Response.json({ serverVersion: "test", protocol: { version: CURRENT_PROTOCOL_VERSION }, features: {} });
    expect(init?.signal).toBe(signal);
    calls.push(`${init?.method ?? "GET"} ${url.pathname + url.search}`);
    return Response.json(url.pathname === "/commands" ? { commands: [entry] } : defaults);
  } });

  const options = { cwd: "/remote repo", signal };
  await expect(client.runtime.getDefaults(options)).resolves.toEqual(defaults);
  await expect(client.runtime.listCommands(options)).resolves.toEqual([entry]);
  expect(calls).toEqual(["GET /runtime/defaults?cwd=%2Fremote+repo", "GET /commands?cwd=%2Fremote+repo"]);
});
