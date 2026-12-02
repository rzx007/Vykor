import { expect, it } from "vitest";
import { VykorClient } from "../../../index.js";
import { CURRENT_PROTOCOL_VERSION } from "@vykor/protocol";

function fixture() {
  let library = "library-a", owner = "owner-a";
  const sent: { path: string; body: Record<string, unknown> }[] = [];
  const makeClient = () => new VykorClient({ baseUrl: "http://localhost:9000", token: "vks1_" + "a".repeat(64), fetch: async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (path === "/capabilities") return Response.json({ serverVersion: "test", protocol: { version: CURRENT_PROTOCOL_VERSION },
      features: { scopedSessionReads: 3, ordinarySessionPrompt: 3, ordinarySessionCreate: 3, ordinarySessionOperations: 3, auxiliarySessions: 2 } });
    if (path === "/session-sidebar/library") return Response.json({ id: library });
    if (path === "/session-sidebar/write-access") return Response.json({ libraryID: library, clientID: owner, operations: ["prompt", "create", "auxiliary.destroy"] });
    if (path === "/sessions") return Response.json({ sessions: [] });
    const body = init?.body ? JSON.parse(String(init.body)) : Object.fromEntries(new URL(String(url)).searchParams);
    sent.push({ path, body });
    if (body.libraryID !== library || body.clientID && body.clientID !== owner) return Response.json({ error: "identity changed" }, { status: 409 });
    return Response.json({ status: "admitted", session: { id: "session" } });
  } });
  return { client: makeClient(), makeClient, sent, changeLibrary() { library = "library-b"; }, changeOwner() { owner = "owner-b"; } };
}

it("ordinary writes and temporary calls fill internal identities without caller fields", async () => {
  const f = fixture();
  await f.client.session.prompt({ sessionID: "s", text: "hello" });
  await f.client.session.rename({ sessionID: "s", title: "renamed" });
  await f.client.session.createTemporary({ sessionID: "t", projectId: "p" });
  expect(f.sent.map(r => r.body.libraryID)).toEqual(["library-a", "library-a", "library-a"]);
  expect(f.sent[2]!.body.clientID).toBe("owner-a");
});

it("a bound client does not silently adopt another library for a new write", async () => {
  const f = fixture();
  await f.client.session.prompt({ sessionID: "s", text: "first" });
  f.changeLibrary();
  await expect(f.client.session.prompt({ sessionID: "s", text: "second" })).rejects.toMatchObject({ status: 409 });
  expect(f.sent.filter(r => r.body.libraryID === "library-b")).toHaveLength(0);
});

it("serialized prepared requests retain their original library in a new client", async () => {
  const f = fixture();
  const saved = JSON.parse(JSON.stringify(await f.client.session.prepare({ sessionID: "s", inputID: "input", text: "original" })));
  expect(saved).not.toHaveProperty("libraryID");
  expect(saved).not.toHaveProperty("clientID");
  f.changeLibrary();
  const replacement = f.makeClient();
  await expect(replacement.session.reconcilePrompt(saved)).rejects.toMatchObject({ status: 409 });
  await expect(replacement.session.library()).resolves.toBe("library-b");
  await expect(replacement.session.list()).resolves.toEqual([]);
  await replacement.session.prompt({ sessionID: "new-session", text: "new request" });
  expect(f.sent.at(-1)?.body.libraryID).toBe("library-b");
  expect(f.sent.some(r => r.body.libraryID === "library-a")).toBe(false);
  expect(f.sent.some(r => r.body.recovery !== undefined)).toBe(false);
});

it("a temporary recovery keeps the original owner after owner replacement", async () => {
  const f = fixture();
  const saved = await f.client.session.prepare({ sessionID: "temporary", projectId: "p" }, { temporary: true });
  f.changeOwner();
  await expect(f.client.session.createTemporary(saved)).rejects.toMatchObject({ status: 409 });
  expect(f.sent).toHaveLength(0);
});

it("selecting sessions binds the library before a subsequent write", async () => {
  const f = fixture();
  await f.client.session.list();
  f.changeLibrary();
  await expect(f.client.session.prompt({ sessionID: "s", text: "old selection" })).rejects.toMatchObject({ status: 409 });
  expect(f.sent.some(r => r.body.libraryID === "library-b")).toBe(false);
});

it("parallel preparation consistently captures one library", async () => {
  const f = fixture();
  const records = await Promise.all(["a", "b"].map(sessionID => f.client.session.prepare({ sessionID })));
  expect(JSON.parse(records[0]!.recovery).slice(0, 3)).toEqual(JSON.parse(records[1]!.recovery).slice(0, 3));
});

it("migrates old persisted fields inside the SDK and strips them from prepared records", async () => {
  const f = fixture();
  const saved = await f.client.session.prepare({ sessionID: "s", inputID: "input", text: "old", libraryID: "library-a", clientID: "owner-a" });
  expect(saved).not.toHaveProperty("libraryID");
  expect(saved).not.toHaveProperty("clientID");
  await f.client.session.prompt(saved);
  expect(f.sent[0]!.body).not.toHaveProperty("recovery");
  expect(f.sent[0]!.body).not.toHaveProperty("clientID");
  f.changeOwner();
  await expect(f.client.session.prompt(saved)).rejects.toMatchObject({ status: 409 });
  expect(f.sent).toHaveLength(1);
});

it("rejects malformed recovery without dispatching a mutation", async () => {
  const f = fixture();
  await expect(f.client.session.prompt({ sessionID: "s", text: "bad", recovery: "invalid" })).rejects.toThrow("Invalid session recovery");
  expect(f.sent).toHaveLength(0);
});

it("prepared prompt and fork defaults retain their request IDs across serialization and retry", async () => {
  const f = fixture();
  const prompt = JSON.parse(JSON.stringify(await f.client.session.prepare({ sessionID: "s", text: "original" })));
  await f.client.session.prompt(prompt);
  await f.makeClient().session.prompt(prompt);
  expect(f.sent[0]!.body.id).toBe(f.sent[1]!.body.id);
  await f.makeClient().session.reconcilePrompt(prompt);
  expect(f.sent[2]!.body.id).toBe(f.sent[0]!.body.id);
  const fork = JSON.parse(JSON.stringify(await f.client.session.prepare({ sessionID: "s" })));
  await f.client.session.fork(fork);
  await f.makeClient().session.fork(fork);
  expect(f.sent[3]!.body.forkID).toBe(f.sent[4]!.body.forkID);
  expect(f.sent.every(r => r.body.recovery === undefined)).toBe(true);
});

it("reconciliation refuses missing original context even after a new client was bootstrapped", async () => {
  const f = fixture();
  await f.client.session.writeAccess();
  await expect(f.client.session.reconcilePrompt({ sessionID: "s", inputID: "original", text: "old" })).rejects.toThrow("缺少原发送请求的恢复信息");
  await expect(f.client.session.reconcileCreation({ sessionID: "s", projectId: "p", location: "current" })).rejects.toThrow("缺少原创建请求的恢复信息");
  expect(f.sent).toHaveLength(0);
});
