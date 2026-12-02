import { createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import type { pluginArchiveExtension } from "@vykor/plugin-sources";

export async function withStagedPluginArchive<T>(
  archive: Blob,
  extension: NonNullable<ReturnType<typeof pluginArchiveExtension>>,
  signal: AbortSignal,
  operation: (archivePath: string) => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  const root = await mkdtemp(join(tmpdir(), "vykor-plugin-upload-"));
  try {
    const archivePath = join(root, "archive" + extension);
    const source = Readable.fromWeb(archive.stream() as NodeReadableStream<Uint8Array>);
    await pipeline(source, createWriteStream(archivePath, { flags: "wx", mode: 0o600 }), { signal });
    return await operation(archivePath);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 }).catch(error => {
      console.warn("Could not remove temporary plugin archive", error);
    });
  }
}
