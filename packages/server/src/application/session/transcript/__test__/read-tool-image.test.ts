import { mkdir, mkdtemp, readFile, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionMessagePartRecord } from "@vykor/domain-contracts/sessions";
import { afterEach, beforeEach, expect, it } from "vitest";
import { readToolImage, readToolImageSource } from "../read-tool-image.js";

const fixtures = new URL("../../../../../../domain-contracts/src/attachments/__test__/fixtures/", import.meta.url);
let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "vykor-read-file-")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

function savedPart(path: string, mediaType = "image/png", sizeBytes?: number): SessionMessagePartRecord {
  return {
    id: "part", sessionId: "session", messageId: "message", seq: 1, type: "tool", status: "completed",
    toolName: "Read", output: { content: [{ type: "image", source: { type: "file", path, mediaType, sizeBytes } }] },
    metadata: {}, createdAt: 1, updatedAt: 1,
  };
}

it("reads only the bytes of a successful file image result", async () => {
  const bytes = await readFile(new URL("solid-1x1.png", fixtures));
  const path = join(root, "picture.PNG");
  await writeFile(path, bytes);
  expect(await readToolImage(savedPart(path), AbortSignal.timeout(1_000), root)).toEqual({
    ok: true, mediaType: "image/png", bytes,
  });
  expect(readToolImageSource(savedPart("relative.png"))).toBeUndefined();
});

it("rejects a file whose length changed after Read recorded it", async () => {
  const bytes = await readFile(new URL("solid-1x1.png", fixtures));
  const path = join(root, "changed.png");
  await writeFile(path, bytes);
  expect(await readToolImage(savedPart(path, "image/png", bytes.length - 1), AbortSignal.timeout(1_000), root))
    .toEqual({ ok: false, status: 404 });
});

it("rejects a directory and a missing file", async () => {
  const directory = join(root, "directory.png");
  await mkdir(directory);
  for (const path of [directory, join(root, "missing.png")]) {
    expect(await readToolImage(savedPart(path), AbortSignal.timeout(1_000), root)).toEqual({
      ok: false, status: 404,
    });
  }
});

it.each([
  ["photo.jpg", "image/png", "solid-1x1.png"],
  ["photo.png", "image/png", "layout-10x20-65-frames.gif"],
  ["photo", "image/svg+xml", "solid-1x1.png"],
])("rejects an extension, signature or declaration mismatch for %s", async (name, mediaType, fixture) => {
  const path = join(root, name);
  await writeFile(path, await readFile(new URL(fixture, fixtures)));
  expect(await readToolImage(savedPart(path, mediaType), AbortSignal.timeout(1_000), root)).toEqual({
    ok: false, status: 415,
  });
});

it("rejects an oversize file, dimensions and frame count", async () => {
  const png = await readFile(new URL("solid-1x1.png", fixtures));
  const path = join(root, "too-big.png");
  await writeFile(path, png);
  await truncate(path, 10 * 1024 * 1024 + 1);
  expect(await readToolImage(savedPart(path), AbortSignal.timeout(1_000), root)).toEqual({ ok: false, status: 413 });
  png.writeUInt32BE(8193, 16);
  await writeFile(path, png);
  expect(await readToolImage(savedPart(path), AbortSignal.timeout(1_000), root)).toEqual({ ok: false, status: 413 });
  const gif = join(root, "animation.gif");
  await writeFile(gif, await readFile(new URL("layout-10x20-65-frames.gif", fixtures)));
  expect(await readToolImage(savedPart(gif, "image/gif"), AbortSignal.timeout(1_000), root)).toEqual({ ok: false, status: 413 });
});

it("fails with the original cancellation reason before opening a result", async () => {
  const stop = new Error("cancelled before read");
  await expect(readToolImage(savedPart(join(root, "absent.png")), AbortSignal.abort(stop), root)).rejects.toBe(stop);
});
