import { CURRENT_PROTOCOL_VERSION, type PluginAppToolRequest } from "@vykor/protocol";
import { expect, it } from "vitest";
import { VykorClient } from "../../../transport/http-client.js";

it("copies the fixed request before handshake and checks response identity and revision", async () => {
  const handshake = Promise.withResolvers<void>();
  const requests: Request[] = [];
  const input: PluginAppToolRequest = {
    source: { sessionId: "s /", appId: "a" }, lease: { token: "opaque", backendGeneration: "g" },
    requestId: "request", expectedRevision: 7, toolName: "save", args: { value: 1 },
  };
  const receipt = {
    source: { ...input.source }, requestId: "request", expectedRevision: 7,
    acceptedRevision: 8, runId: "run", status: "pending", executionState: "not_started",
  };
  const resource = new VykorClient({ baseUrl: "http://daemon.test", fetch: async (url, init) => {
    if (new URL(String(url)).pathname === "/capabilities") {
      await handshake.promise;
      return Response.json({ serverVersion: "test", protocol: { version: CURRENT_PROTOCOL_VERSION }, features: { pluginApps: 1 } });
    }
    requests.push(new Request(url, init));
    return Response.json({ receipt });
  } }).pluginApps;

  const pending = resource.invoke(input);
  input.args.value = 99;
  input.expectedRevision = 9;
  handshake.resolve();
  expect((await pending).receipt.expectedRevision).toBe(7);
  expect(await requests[0]!.json()).toMatchObject({ expectedRevision: 7, args: { value: 1 }, lease: { token: "opaque" } });
  expect(new URL(requests[0]!.url).pathname).toBe("/sessions/s%20%2F/plugin-apps/a/actions");

  receipt.source.appId = "foreign";
  await expect(resource.getAction({ source: input.source, requestId: "request" })).rejects.toThrow("plugin_app_receipt_mismatch");
  receipt.source.appId = input.source.appId;
  receipt.acceptedRevision = 9;
  await expect(resource.getAction({ source: input.source, requestId: "request" })).rejects.toThrow("plugin_app_receipt_mismatch");
});

it("rejects invalid fixed arguments before networking", async () => {
  const resource = new VykorClient({ baseUrl: "http://daemon.test", fetch: async () => { throw new Error("unexpected network"); } }).pluginApps;
  await expect(resource.invoke({ source: { sessionId: "s", appId: "a" }, lease: { token: "t", backendGeneration: "g" },
    requestId: "r", expectedRevision: 0, toolName: "save", args: { value: NaN } })).rejects.toThrow("invalid_json");
});

it("requires an explicit model readiness result when preparing an app", async () => {
  const source = { sessionId: "session", appId: "app" };
  let response: object = { source };
  const resource = new VykorClient({ baseUrl: "http://daemon.test", fetch: async (url, init) => {
    if (new URL(String(url)).pathname === "/capabilities")
      return Response.json({ serverVersion: "test", protocol: { version: CURRENT_PROTOCOL_VERSION }, features: { pluginApps: 1 } });
    expect(new URL(String(url)).pathname).toBe("/sessions/session/plugin-apps/app/prepare");
    expect(init?.method).toBe("POST");
    return Response.json(response);
  } }).pluginApps;
  await expect(resource.prepare(source)).rejects.toThrow("plugin_app_model_readiness_missing");
  response = { source, modelReady: false };
  await expect(resource.prepare(source)).resolves.toMatchObject({ source, modelReady: false });
});
