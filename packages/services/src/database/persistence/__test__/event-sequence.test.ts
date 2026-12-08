import { mkdirSync, mkdtempSync, renameSync, rmdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { emptyState } from "../../../session-runtime/persistence/store-state.js";
import { DurableEventSequence } from "../event-sequence.js";
import { SessionDatabase } from "../../session-database.js";

describe("DurableEventSequence", () => {
  it("restores its in-memory cursor from a transaction snapshot", () => {
    const directory = mkdtempSync(join(tmpdir(), "vk-event-sequence-"));
    const path = join(directory, "sessions.db");
    try {
      const database = SessionDatabase.open({ path });
      const state = emptyState();
      const sequence = DurableEventSequence.load(database.orm, state);
      expect(sequence.allocate()).toBe(1);
      const snapshot = sequence.snapshot();
      expect(sequence.allocate()).toBe(2);

      sequence.restore(snapshot);

      expect(state.nextEventSeq).toBe(2);
      database.close();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("does not reuse a reserved sequence window after restart", () => {
    const directory = mkdtempSync(join(tmpdir(), "vk-event-sequence-restart-"));
    const path = join(directory, "sessions.db");
    try {
      const firstDatabase = SessionDatabase.open({ path });
      const first = DurableEventSequence.load(firstDatabase.orm, emptyState());
      expect(first.allocate()).toBe(1);
      expect(first.snapshot().reservedThrough).toBe(1024);
      firstDatabase.close();

      const secondDatabase = SessionDatabase.open({ path });
      const secondState = emptyState();
      const second = DurableEventSequence.load(
        secondDatabase.orm,
        secondState,
      );
      expect(second.allocate()).toBe(1025);
      expect(secondState.nextEventSeq).toBe(1026);
      secondDatabase.close();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("keeps the reservation local to its library when the database file is replaced", () => {
    const directory = mkdtempSync(join(tmpdir(), "vk-event-sequence-library-"));
    const path = join(directory, "sessions.db");
    try {
      const original = SessionDatabase.open({ path });
      try {
        expect(DurableEventSequence.load(original.orm, emptyState(), original).allocate()).toBe(1);
      } finally {
        original.close();
      }
      renameSync(path, join(directory, "original.db"));

      const replacement = SessionDatabase.open({ path });
      try {
        expect(replacement.libraryId).not.toBe(original.libraryId);
        expect(DurableEventSequence.load(replacement.orm, emptyState(), replacement).allocate()).toBe(1);
      } finally {
        replacement.close();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("does not issue a sequence when saving the reservation fails", () => {
    const directory = mkdtempSync(join(tmpdir(), "vk-event-sequence-retry-"));
    const path = join(directory, "sessions.db");
    const database = SessionDatabase.open({ path });
    try {
      const sequence = DurableEventSequence.load(database.orm, emptyState(), database);
      const obstruction = `${path}.event-seq`;
      mkdirSync(obstruction);
      expect(() => sequence.allocate()).toThrow();
      expect(sequence.snapshot()).toEqual({ next: 1, reservedThrough: 0 });
      rmdirSync(obstruction);
      expect(sequence.allocate()).toBe(1);
    } finally {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
