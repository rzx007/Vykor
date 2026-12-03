import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { VykorClient } from "@rzx/client";
import { CURRENT_PROTOCOL_VERSION, PROTOCOL_VERSION_HEADER } from "@vykor/protocol";
import type { ContextService } from "../../../packages/server/src/application/settings-api.js";
import { VykorHttpServer } from "../../../packages/server/src/http/server.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

it.each(["temporary.destroy", "session.archive", "session.delete"] as const)(
  "finishes %s with two real SDK observers after an in-flight catalog read releases",
  async operation => {
    const directory = mkdtempSync(join(tmpdir(), "vykor-observed-close-"));
    const entered = deferred();
    const release = deferred();
    const server = new VykorHttpServer({ storePath: join(directory, "sessions.db"), token: "instance", logger: () => {},
      getSettingsForCwd: async () => ({ model: "test" }) as never,
      services: { context: { composerCatalog: async () => {
        entered.resolve();
        await release.promise;
        return { commands: [], plugins: [], contextUsage: null };
      } } as unknown as ContextService },
    });
    const { url } = await server.listen();
    const lifetime = new AbortController();
    const observers: Promise<void>[] = [];
    let reading: Promise<unknown> | undefined;
    let closing: Promise<unknown> | undefined;
    try {
      const project = await server.application.projects.inspect(directory);
      const parent = server.store.sessions.create({ id: "parent", cwd: directory, model: "test", projectId: project.id });
      const untouched = server.store.sessions.create({ id: "untouched", cwd: directory, model: "test", projectId: project.id });
      const clientId = randomUUID();
      const connect = async () => {
        const grant = await fetch(url + "/session-access", { method: "POST", headers: {
          authorization: "Bearer instance", [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION), "content-type": "application/json",
        }, body: JSON.stringify({ clientId, projectIds: [project.id],
          operations: ["create", "auxiliary.destroy", "session.fork", "session.archive", "session.delete"] }) });
        expect(grant.status).toBe(201);
        return new VykorClient({ baseUrl: url, token: (await grant.json()).token });
      };
      const client = await connect();
      const otherWindow = await connect();
      const target = await client.session.prepare({ sessionID: "temporary-" + randomUUID() }, { temporary: operation === "temporary.destroy" });
      if (operation === "temporary.destroy") await client.session.createTemporary({ ...target, projectId: project.id });
      else {
        target.sessionID = "fork-" + randomUUID();
        await client.session.fork({ sessionID: parent.id, forkID: target.sessionID, copyHistory: false });
      }
      const observe = async (reader: VykorClient) => {
        const connected = deferred();
        observers.push((async () => {
          try {
            for await (const view of reader.session.subscribe({ sessionID: target.sessionID, signal: lifetime.signal }))
              if (view.status === "connected") connected.resolve();
          } catch (error) {
            if (!lifetime.signal.aborted && server.store.sessions.get(target.sessionID)) throw error;
          }
        })());
        await connected.promise;
      };
      await observe(client);
      await observe(otherWindow);
      await expect.poll(() => server.application.events.subscriberCount).toBeGreaterThanOrEqual(2);
      const ordinaryTarget = { sessionID: target.sessionID, recovery: target.recovery };
      const performClose = () => operation === "temporary.destroy" ? client.session.destroyTemporary(target)
        : operation === "session.archive" ? client.session.archive(ordinaryTarget) : client.session.delete(ordinaryTarget);
      let mutation: ReturnType<typeof server.application.control.acquireCwdMutation>;
      await expect.poll(() => mutation ??= server.application.control.acquireCwdMutation(directory), { timeout: 5_000 }).toBeDefined();
      try {
        await expect(performClose()).rejects.toMatchObject({ status: 409 });
        expect(server.store.sessions.get(target.sessionID)?.status).toBe("idle");
      } finally { mutation?.release(); }
      reading = client.session.composerCatalog({ sessionID: target.sessionID }, { signal: lifetime.signal });
      await entered.promise;
      let outcome: unknown;
      closing = performClose()
        .then(value => { outcome = value; }, error => { outcome = error; });
      await expect.poll(() => ({ status: server.store.sessions.get(target.sessionID)?.status,
        error: outcome instanceof Error ? outcome.message : undefined }), { timeout: 1_000 })
        .toEqual({ status: "closing", error: undefined });
      expect(outcome).toBeUndefined();
      expect(server.application.control.acquireComposerCatalogUsage(target.sessionID, directory)).toBeUndefined();
      release.resolve();
      await Promise.allSettled([reading]);
      await closing;
      expect(outcome).not.toBeInstanceOf(Error);
      expect(server.store.sessions.get(untouched.id)?.status).toBe("idle");
      if (operation === "session.archive") {
        expect(server.store.sessions.get(target.sessionID)?.status).toBe("archived");
        await client.session.delete(ordinaryTarget);
      }
      expect(server.store.sessions.get(target.sessionID)).toBeUndefined();
    } finally {
      release.resolve();
      lifetime.abort();
      await Promise.allSettled([...observers, ...(reading ? [reading] : []), ...(closing ? [closing] : [])]);
      await server.close();
      rmSync(directory, { recursive: true, force: true });
    }
  },
);
