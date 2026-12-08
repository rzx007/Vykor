import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { SessionStore } from "../../../session-runtime/store.js";
import { loadSessionReadModel } from "../read-model.js";
import { SessionDatabase } from "../../session-database.js";

describe("loadSessionReadModel", () => {
  it("rolls back the owner claim and new index if loading an existing store fails", () => {
    const directory = mkdtempSync(join(tmpdir(), "vk-read-model-owner-"));
    const path = join(directory, "sessions.db");
    const claim = { ownerId: "test", pid: process.pid, staleAfterMs: 30_000 };
    try {
      const seed = new SessionStore({ path });
      try {
        seed.sessions.create({ id: "s1", cwd: directory, model: "m" });
      } finally {
        seed.close();
      }
      const { connection } = SessionDatabase.open({ path });
      try {
        connection.prepare("UPDATE session SET metadata_json = 'invalid JSON' WHERE id = 's1'").run();
        expect(() => SessionStore.openForApplication({ path }, claim)).toThrow(SyntaxError);
        expect(connection.prepare("SELECT owner_id FROM application_owner").all()).toEqual([]);
        expect(connection.prepare("SELECT name FROM sqlite_schema WHERE name = 'session_event_type_session_seq_idx'").get()).toBeUndefined();
        connection.prepare("UPDATE session SET metadata_json = '{}' WHERE id = 's1'").run();
        const { store, lease } = SessionStore.openForApplication({ path }, claim);
        try {
          expect(store.sessions.get("s1")?.id).toBe("s1");
          expect(lease.generation).toBe(1);
          expect(() => store.acquireApplicationOwner({ ...lease })).toThrow("not available for handoff");
          expect(store.acquireApplicationOwner(lease)).toBe(lease);
          expect(() => store.acquireApplicationOwner(lease)).toThrow("not available for handoff");
        } finally {
          store.releaseApplicationOwner(lease);
          store.close();
        }
      } finally {
        connection.close();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("rehydrates the canonical session graph and event cursor", () => {
    const directory = mkdtempSync(join(tmpdir(), "vk-read-model-"));
    const path = join(directory, "sessions.db");
    try {
      const store = new SessionStore({ path });
      store.sessions.create({ id: "s1", cwd: process.cwd(), model: "m" });
      const input = store.conversationTransactions.admitPrompt({
        id: "i1",
        sessionId: "s1",
        content: "hello",
      });
      store.runs.createRun({ id: "r1", sessionId: "s1", inputId: input.id });
      store.close();

      const database = SessionDatabase.open({ path });
      try {
        const loaded = loadSessionReadModel(database.orm);
        expect(Object.keys(loaded.state.sessions)).toEqual(["s1"]);
        expect(Object.keys(loaded.state.inputs)).toEqual(["i1"]);
        expect(Object.keys(loaded.state.runs)).toEqual(["r1"]);
        expect(loaded.state.events).toEqual([]);
        expect(loaded.reservedEventSeq).toBe(1024);
        expect(loaded.state.nextEventSeq).toBe(1025);
      } finally {
        database.close();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
