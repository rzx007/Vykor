import { readFile, stat } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { expect, it } from "vitest";
import { withStagedPluginArchive } from "../plugin-archive-upload.js";

it("stages each upload in a private directory and removes it after success or failure", async () => {
  const roots: string[] = [];
  const archive = new File(["plugin bytes"], "../../untrusted.TGZ");
  const signal = new AbortController().signal;
  const prepared = async (archivePath: string) => {
    roots.push(dirname(archivePath));
    expect(basename(archivePath)).toBe("archive.tar.gz");
    expect(await readFile(archivePath, "utf8")).toBe("plugin bytes");
  };

  await expect(withStagedPluginArchive(archive, ".tar.gz", signal, async path => {
    await prepared(path);
    return "preview";
  })).resolves.toBe("preview");
  await expect(withStagedPluginArchive(archive, ".tar.gz", signal, async path => {
    await prepared(path);
    throw new Error("install failed");
  })).rejects.toThrow("install failed");
  expect(new Set(roots).size).toBe(2);
  for (const root of roots) await expect(stat(root)).rejects.toMatchObject({ code: "ENOENT" });
});
