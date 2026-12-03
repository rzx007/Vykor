import { expect, it } from "vitest";
import { CURRENT_PROTOCOL_VERSION } from "@vykor/protocol";
import { AttachmentResource } from "../attachment-resource.js";
import { HttpTransport } from "../../../transport/http-transport.js";

it.each(["status", "discard"])("requires draft recovery capability before %s and keeps the credential on the scoped path", async operation => {
  for (const version of [2, 3]) {
    const calls: Array<{ path: string; method?: string; token: string | null; signal?: AbortSignal | null }> = [];
    const stop = new AbortController();
    const resource = new AttachmentResource(new HttpTransport({ baseUrl: "http://localhost", token: "original-scope", fetch: async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === "/capabilities") return Response.json({ serverVersion: "test", protocol: { version: CURRENT_PROTOCOL_VERSION },
        features: { ordinarySessionPrompt: version } });
      calls.push({ path, method: init?.method, token: new Headers(init?.headers).get("authorization"), signal: init?.signal });
      return Response.json({ status: operation === "status" ? "unknown" : "discarded" });
    } }));
    const result = operation === "status" ? resource.draftStatus({ draftID: "draft/a" }, { signal: stop.signal })
      : resource.discardDraft({ draftID: "draft/a" }, { signal: stop.signal });
    if (version === 2) {
      await expect(result).rejects.toMatchObject({ status: 426 });
      expect(calls).toEqual([]);
    } else {
      expect(await result).toEqual({ status: operation === "status" ? "unknown" : "discarded" });
      expect(calls).toEqual([{ path: `/attachments/drafts/draft%2Fa${operation === "discard" ? "/discard" : ""}`,
        method: operation === "discard" ? "POST" : "GET", token: "Bearer original-scope", signal: stop.signal }]);
    }
  }
});

it("rejects a ready draft response whose asset is not ready", async () => {
  const resource = new AttachmentResource(new HttpTransport({ baseUrl: "http://localhost", fetch: async input => {
    if (String(input).endsWith("/capabilities")) return Response.json({ serverVersion: "test", protocol: { version: CURRENT_PROTOCOL_VERSION },
      features: { ordinarySessionPrompt: 3 } });
    return Response.json({ status: "ready", asset: { id: "asset", displayName: "a.txt", status: "failed", failureCode: "attachment_aborted", createdAt: 1, updatedAt: 1 } });
  } }));
  await expect(resource.draftStatus({ draftID: "draft" })).rejects.toThrow(/ready asset/);
});
