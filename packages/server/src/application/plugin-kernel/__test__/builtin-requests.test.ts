import { expect, it } from "vitest";
import { PluginKernel } from "@vykor/plugins";
import { BuiltinRequests } from "../builtin-requests.js";

it("内置服务抛错也要释放临时连接并作废请求编号", async () => {
  const kernel = new PluginKernel({ plugins: [] });
  const requests = new BuiltinRequests<string>(kernel, "test");
  let ticket: unknown;
  kernel.registerBuiltin("test.sender", "1", {
    inject: {}, provides: { test: {
      contract: "test.sender@1", fingerprint: "test.sender.v1",
      methods: { send: { input: { request: "string" }, output: "boolean" } },
    } },
  }, ctx => {
    ctx.provide("test", { send(input) {
      ticket = input;
      expect(requests.get(input)).toBe("private");
      throw new Error("failed");
    } });
  });
  try {
    await expect(requests.call("test.sender", "send", "private")).rejects.toThrow();
    expect(ticket).toEqual({ request: expect.any(String) });
    expect(() => requests.get(ticket)).toThrow("stale_request");
    expect(kernel.stats().requests).toBe(0);
  } finally { await kernel.close(); }
});
