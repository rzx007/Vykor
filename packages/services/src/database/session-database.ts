import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";

import Database from "better-sqlite3";
import { drizzle, type BetterSQLite3Database } from "drizzle-orm/better-sqlite3";

import * as schema from "../session-runtime/schema.js";
import { applySessionMigrations } from "./migrations.js";

export interface SessionDatabaseOptions {
  path: string;
  fileMustExist?: boolean;
}

export class SessionDatabase {
  readonly path: string;
  readonly libraryId: string;
  readonly connection: Database.Database;
  readonly orm: BetterSQLite3Database<typeof schema>;

  private constructor(path: string, connection: Database.Database) {
    this.path = path;
    const file = statSync(path, { bigint: true });
    // A database moved on the same volume retains its identity. A new file at
    // the same path does not inherit cursors from the previous library.
    this.libraryId = file.ino && file.birthtimeNs > 0n
      ? createHash("sha256").update(`${file.dev}:${file.ino}:${file.birthtimeNs}`).digest("hex")
      : randomUUID();
    this.connection = connection;
    this.orm = drizzle(connection, { schema });
  }

  static open({ path: filename, fileMustExist = false }: SessionDatabaseOptions): SessionDatabase {
    const path = resolve(filename);
    if (!fileMustExist) mkdirSync(dirname(path), { recursive: true });
    const connection = new Database(path, { fileMustExist });
    try {
      connection.pragma("journal_mode = WAL");
      connection.pragma("foreign_keys = ON");
      connection.pragma("busy_timeout = 5000");
      connection.pragma("synchronous = NORMAL");
      applySessionMigrations(connection);
      return new SessionDatabase(path, connection);
    } catch (error) {
      connection.close();
      throw error;
    }
  }

  close(): void {
    this.connection.close();
  }
}
