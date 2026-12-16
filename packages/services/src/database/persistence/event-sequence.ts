import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";

import { eq } from "drizzle-orm";

import type { SessionState } from "../../session-runtime/persistence/store-state.js";
import { sessionEventSequence } from "../../session-runtime/schema.js";
import type { SessionDatabase } from "../session-database.js";

export const EVENT_SEQUENCE_BLOCK_SIZE = 1024;

export interface EventSequenceSnapshot {
  next: number;
  reservedThrough: number;
}

interface SequenceReservation {
  path: string;
  libraryId: string;
  through: number;
}

function readReservation(database: Pick<SessionDatabase, "path" | "libraryId">): SequenceReservation {
  const reservation = { path: `${database.path}.event-seq`, libraryId: database.libraryId, through: 0 };
  try {
    const stored = JSON.parse(readFileSync(reservation.path, "utf8")) as {
      libraryId?: unknown; through?: unknown;
    } | null;
    if (stored?.libraryId === reservation.libraryId) {
      if (typeof stored.through !== "number" || !Number.isSafeInteger(stored.through) || stored.through < 0)
        throw new Error("Invalid event sequence reservation");
      reservation.through = stored.through;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return reservation;
}

export class DurableEventSequence {
  private constructor(
    private readonly database: SessionDatabase["orm"],
    private readonly state: SessionState,
    private reservedThrough: number,
    private reservation?: SequenceReservation,
  ) {}

  static load(
    database: SessionDatabase["orm"],
    state: SessionState,
    ownedDatabase?: Pick<SessionDatabase, "path" | "libraryId">,
  ): DurableEventSequence {
    const row = database.select().from(sessionEventSequence)
      .where(eq(sessionEventSequence.id, 1)).get();
    const reservation = ownedDatabase && readReservation(ownedDatabase);
    const reservedThrough = Math.max(row?.reservedThrough ?? 0, reservation?.through ?? 0);
    state.nextEventSeq = Math.max(state.nextEventSeq, reservedThrough + 1);
    const sequence = new DurableEventSequence(database, state, reservedThrough, reservation);
    sequence.saveReservation(state.nextEventSeq - 1);
    return sequence;
  }

  allocate(): number {
    if (this.state.nextEventSeq > this.reservedThrough) {
      const reservedThrough =
        this.state.nextEventSeq + EVENT_SEQUENCE_BLOCK_SIZE - 1;
      this.saveReservation(reservedThrough);
      this.database.insert(sessionEventSequence).values({ id: 1, reservedThrough })
        .onConflictDoUpdate({ target: sessionEventSequence.id, set: { reservedThrough } }).run();
      this.reservedThrough = reservedThrough;
    }
    return this.state.nextEventSeq++;
  }

  private saveReservation(through: number): void {
    const reservation = this.reservation;
    if (!reservation || reservation.through >= through) return;
    // Write before allocating any event in the block. A failed SQLite commit can
    // leave gaps, but restoring an older database must never reuse issued numbers.
    const temporary = `${reservation.path}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify({ libraryId: reservation.libraryId, through }), {
        mode: 0o600, flush: true,
      });
      renameSync(temporary, reservation.path);
      reservation.through = through;
    } finally {
      rmSync(temporary, { force: true });
    }
  }

  snapshot(): EventSequenceSnapshot {
    return { next: this.state.nextEventSeq, reservedThrough: this.reservedThrough };
  }

  stopSavingReservation(): void {
    this.reservation = undefined;
  }

  restore(snapshot: EventSequenceSnapshot): void {
    this.state.nextEventSeq = snapshot.next;
    this.reservedThrough = snapshot.reservedThrough;
  }
}
