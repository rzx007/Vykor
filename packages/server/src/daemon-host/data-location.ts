import { readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { getDataDir } from "@vykor/host-config";
import { isCompleteAbsolutePath } from "@vykor/host-config/paths";

export interface RegisteredDataLocation {
  directory: string;
  storePath: string;
}

export interface DataLocationState {
  version: 1;
  location: RegisteredDataLocation;
}

export function dataLocationFile(baseDataDirectory: string): string {
  return join(baseDataDirectory, "daemon", "data-location.json");
}

export function defaultDataLocation(directory: string): RegisteredDataLocation {
  return { directory, storePath: join(directory, "session-runtime", "sessions.db") };
}

export async function readDataLocationState(path: string): Promise<DataLocationState | undefined> {
  const saved = await readJson(path);
  return parseDataLocationState(saved, path);
}

function parseDataLocationState(saved: unknown, path: string): DataLocationState | undefined {
  if (saved === undefined) return undefined;
  const value = saved as Partial<DataLocationState> | null;
  const location = value?.version === 1 && parseLocation(value.location);
  if (!location) throw new Error(`Invalid daemon data location: ${path}`);
  return { version: 1, location };
}

/** Default application entries must verify the current registration before opening a database. */
export function assertCanonicalDataLocation(): void {
  const directory = getDataDir(), canonical = defaultDataLocation(directory);
  const path = dataLocationFile(directory);
  let text: string;
  try { text = readFileSync(path, "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  const selected = parseDataLocationState(JSON.parse(text), path)!.location;
  if (relative(canonical.directory, selected.directory) || relative(canonical.storePath, selected.storePath))
    throw new Error("登记的数据库与当前数据根不同，请先完成整根迁移。");
}

export async function readLegacyDataLocation(path?: string): Promise<RegisteredDataLocation | undefined> {
  if (!path) return undefined;
  return (await readDataLocationState(path))?.location;
}

export async function readRegisteredDataLocation(
  baseDataDirectory?: string,
): Promise<RegisteredDataLocation | undefined> {
  if (baseDataDirectory === undefined) return defaultDataLocation(getDataDir());
  const saved = await readDataLocationState(dataLocationFile(baseDataDirectory));
  return saved?.location;
}

function parseLocation(value: unknown): RegisteredDataLocation | undefined {
  if (!value || typeof value !== "object" || !("directory" in value) ||
    !isCompleteAbsolutePath(value.directory)) return undefined;
  const directory = resolve(value.directory);
  const storePath = "storePath" in value ? value.storePath : undefined;
  if (storePath === undefined) return defaultDataLocation(directory);
  if (!isCompleteAbsolutePath(storePath)) return undefined;
  return { directory, storePath: resolve(storePath) };
}

async function readJson(path: string): Promise<DataLocationState | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as DataLocationState;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`Invalid daemon data location: ${path}`);
  }
}
