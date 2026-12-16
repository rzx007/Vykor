import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { extractMarketplaceZip, MAX_PLUGIN_ARCHIVE_BYTES } from "@vykor/plugin-sources";
import { parseSkillMarkdown } from "@vykor/skills";

export const marketplaceSkillMarker = ".vykor-skill-install.json";

export function isSkillName(value: unknown): value is string {
  return typeof value === "string" && value.length <= 64
    && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value)
    && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(value);
}

export async function isSkillDirectory(path: string): Promise<boolean> {
  try {
    const info = await lstat(path);
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new Error(`技能目录已存在且不是普通目录：${path}`);
    }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export async function ensureSkillRoot(owner: string, parts: string[]): Promise<string> {
  let directory = owner;
  for (const part of parts) {
    directory = join(directory, part);
    if (!await isSkillDirectory(directory)) {
      try {
        await mkdir(directory);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !await isSkillDirectory(directory)) throw error;
      }
    }
  }
  return directory;
}

export async function skillTreeDigest(root: string, options: { marketplace?: boolean } = {}): Promise<string> {
  const tree = createHash("sha256");
  let count = 0;
  let bytes = 0;
  async function visit(directory: string, prefix: string) {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((a, b) => a.name < b.name ? -1 : a.name === b.name ? 0 : 1);
    for (const item of entries) {
      if (!prefix && item.name === marketplaceSkillMarker) continue;
      const path = join(directory, item.name);
      const relative = prefix + item.name;
      if (++count > 5000) throw new Error("技能目录文件数量超出限制。");
      if (item.isDirectory()) {
        tree.update(JSON.stringify([relative + "/"]));
        await visit(path, relative + "/");
        continue;
      }
      if (!item.isFile()) throw new Error("技能目录包含链接或特殊文件。");
      if (options.marketplace && prefix && item.name.toLowerCase() === "skill.md") {
        throw new Error("安装包应只包含一个根目录 SKILL.md。");
      }
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(path)) {
        bytes += chunk.length;
        if (bytes > 250 * 1024 * 1024) throw new Error("技能目录大小超出限制。");
        hash.update(chunk);
      }
      tree.update(JSON.stringify([relative, hash.digest("hex")]));
    }
  }
  await visit(root, "");
  return tree.digest("hex");
}

interface StagedSkillArchive {
  name: string;
  directory: string;
  digest: string;
  cleanup(): Promise<void>;
}

export async function stageSkillArchive(
  root: string,
  bytes: Uint8Array,
  signal?: AbortSignal,
): Promise<StagedSkillArchive> {
  signal?.throwIfAborted();
  if (!bytes.byteLength || bytes.byteLength > MAX_PLUGIN_ARCHIVE_BYTES) {
    throw new Error("技能 ZIP 必须非空且不超过 100 MiB。");
  }
  const staging = await mkdtemp(join(dirname(root), ".skill-install-"));
  const cleanup = () => rm(staging, { recursive: true, force: true }).catch(() => undefined);
  try {
    const archive = join(staging, "source.zip");
    const extracted = join(staging, "contents");
    await writeFile(archive, bytes, { flag: "wx", signal });
    await mkdir(extracted);
    await extractMarketplaceZip(archive, extracted);
    signal?.throwIfAborted();

    const entries = await readdir(extracted, { withFileTypes: true });
    const wrapper = entries.length === 1 && entries[0]?.isDirectory() ? entries[0].name : undefined;
    const directory = wrapper ? join(extracted, wrapper) : extracted;
    const entrypoint = join(directory, "SKILL.md");
    const packageEntries = wrapper ? await readdir(directory, { withFileTypes: true }) : entries;
    const entry = packageEntries.find((file) => file.name === "SKILL.md" && file.isFile());
    const skill = entry && await lstat(entrypoint);
    if (!skill?.isFile() || !skill.size || skill.size > 1024 * 1024) {
      throw new Error("技能 ZIP 的根目录或唯一一层外目录应包含有效的 SKILL.md（最多 1 MiB）。");
    }
    if (packageEntries.some((file) => file.name.toLowerCase() === marketplaceSkillMarker)) {
      throw new Error(`技能 ZIP 包含保留文件 ${marketplaceSkillMarker}。`);
    }
    const content = await readFile(entrypoint, "utf8");
    const { name } = parseSkillMarkdown("", content);
    if (!isSkillName(name)) {
      throw new Error("SKILL.md 的技能名应使用小写英文字母、数字和连字符，且最多 64 个字符。");
    }
    if (parseSkillMarkdown(name, content).name !== name) {
      throw new Error("请在 SKILL.md 的头部填写技能描述，避免正文标题被当成技能名。");
    }
    return { name, directory, digest: await skillTreeDigest(directory), cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

export async function commitSkillArchive(
  root: string,
  archive: StagedSkillArchive,
  signal?: AbortSignal,
): Promise<"installed" | "already-installed"> {
  const target = join(root, archive.name);
  const matchesExisting = async () => {
    if (!await isSkillDirectory(target)) return false;
    const digest = await skillTreeDigest(target).catch(() => undefined);
    if (digest !== archive.digest) {
      throw new Error(`同名技能「${archive.name}」已存在，内容与安装包不同，已保留现有文件。`);
    }
    return true;
  };
  if (await matchesExisting()) return "already-installed";
  signal?.throwIfAborted();
  try {
    await rename(archive.directory, target);
    return "installed";
  } catch (error) {
    if (await matchesExisting()) return "already-installed";
    throw error;
  }
}
