import { readFile, readdir, stat } from "node:fs/promises";
import { join, basename, dirname, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { getSkillsDir } from "@vykor/host-config/paths";
import { createBundledSkills } from "./bundled.js";
import { parseSkillMarkdown } from "./parse-skill-markdown.js";

export { BUNDLED_SKILLS, createBundledSkills } from "./bundled.js";
export { parseSkillMarkdown };
export type { ParsedSkillMeta } from "./parse-skill-markdown.js";

export type SkillSource = "bundled" | "user" | "project" | "plugin";

/**
 * 定义技能（Skill）的结构信息。
 */
export interface SkillDefinition {
  name: string;
  description: string;
  content: string;
  path: string;
  source?: SkillSource;
  metadata?: Record<string, unknown>;
  /** 是否允许用户通过 /<name> 斜杠命令调用。缺省 true。 */
  userInvocable: boolean;
  /** 是否禁止模型在 system prompt / Skill 工具中发现并调用。缺省 false。 */
  disableModelInvocation: boolean;
  /** 可选的 model 覆盖。 */
  model?: string;
  /** 可选的参数提示（用于命令补全/帮助）。 */
  argumentHint?: string;
  /** 可选的命令名（用于斜杠命令路由，缺省用 name）。 */
  commandName?: string;
  /** 可选的展示名。 */
  displayName?: string;
}

/**
 * 加载技能时的配置选项。
 */
export interface SkillLoadOptions {
  paths: string[];
  recursive?: boolean;
}

export interface SkillMarkdownLoadOptions {
  source?: SkillSource;
}

export interface SkillDirectoryLoadOptions extends SkillMarkdownLoadOptions {
  recursive?: boolean;
}

export interface CreateSkillRegistrySnapshotOptions {
  bundled?: boolean | readonly SkillDefinition[];
  baseline?: readonly SkillDefinition[];
  plugins?: readonly SkillDefinition[];
  userDirs?: readonly string[];
  userDir?: string;
  projectDirs?: readonly string[];
  strictReads?: boolean;
}

/**
 * 技能注册表，用于管理已加载的技能定义。
 * 提供技能的注册、查询、获取列表和注销功能。
 */
export class SkillRegistry {
  private skills = new Map<string, SkillDefinition>();
  private nonPluginSkills = new Map<string, SkillDefinition>();
  private pluginCommands = new Map<string, SkillDefinition>();

  /**
   * 注册一个技能定义到注册表中。
   * @param skill - 要注册的技能定义对象。
   */
  register(skill: SkillDefinition): void {
    this.skills.set(skill.name, skill);
    if (skill.source === "plugin" && skill.commandName) {
      this.pluginCommands.set(skill.commandName, skill);
    }
    if (skill.source !== "plugin") this.nonPluginSkills.set(skill.name, skill);
  }

  /**
   * 注册全部内置（bundled）技能。
   *
   * 来源优先级：bundled < user < project。bundled 应**最先**注册，
   * 之后 user / project 技能用 register() 按名覆盖（后注册者赢）。
   */
  registerBundled(): void {
    for (const skill of createBundledSkills(getSkillsDir())) {
      this.register(skill);
    }
  }

  /**
   * 根据名称获取单个技能定义。
   * @param name - 技能的名称。
   * @returns 如果找到则返回技能定义，否则返回 undefined。
   */
  get(name: string): SkillDefinition | undefined {
    return this.skills.get(name);
  }

  resolve(name: string): SkillDefinition | undefined {
    const trimmed = name.trim();
    if (!trimmed) return undefined;
    const plugin = this.pluginCommands.get(trimmed);
    if (plugin) return plugin;
    const skill =
      this.get(trimmed) ??
      this.get(trimmed.toLowerCase()) ??
      this.get(trimmed.charAt(0).toUpperCase() + trimmed.slice(1));
    if (skill) return skill;
    return this.getAll().find((candidate) => candidate.commandName === trimmed);
  }

  /**
   * 根据当前技能或具有插件完整命令名的技能路径解析。
   * 普通同名技能仍只保留赢家；插件可通过完整命令名明确选择。
   */
  resolvePath(pathValue: string): SkillDefinition | undefined {
    if (!pathValue.trim()) return undefined;
    const pathKey = normalizePathKey(pathValue);
    return this.getAll().find(
      (skill) => Boolean(skill.path) && normalizePathKey(skill.path) === pathKey,
    );
  }

  /**
   * 获取所有已注册的技能定义列表，并按名称字母顺序排序。
   * @returns 只读的技能定义数组。
   */
  getAll(): readonly SkillDefinition[] {
    return [...new Set([...this.skills.values(), ...this.pluginCommands.values()])].sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Keep the ordinary winner even when a plugin overrides its name. */
  getNonPluginSkills(): readonly SkillDefinition[] {
    return [...this.nonPluginSkills.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Filter ownership before merging these layers into a Run's name winners. */
  getRunCandidates(): readonly SkillDefinition[] {
    return [...this.getNonPluginSkills(), ...this.getAll().filter((skill) => skill.source === "plugin")];
  }

  /**
   * 检查指定名称的技能是否已注册。
   * @param name - 技能的名称。
   * @returns 如果存在则返回 true，否则返回 false。
   */
  has(name: string): boolean {
    return this.skills.has(name);
  }

  /**
   * 从注册表中注销指定名称的技能。
   * @param name - 要注销的技能名称。
   */
  unregister(name: string): void {
    const qualified = this.pluginCommands.get(name);
    if (qualified) {
      this.pluginCommands.delete(name);
      if (this.skills.get(qualified.name) === qualified) this.skills.delete(qualified.name);
      return;
    }
    this.skills.delete(name);
    this.nonPluginSkills.delete(name);
    for (const [command, skill] of this.pluginCommands) {
      if (skill.name === name) this.pluginCommands.delete(command);
    }
  }

  /**
   * 解析并获取指定技能的内容字符串。
   * @param name - 技能的名称。
   * @returns 技能的内容字符串，如果技能不存在则返回 undefined。
   */
  resolveContent(name: string): string | undefined {
    const skill = this.skills.get(name);
    return skill?.content;
  }

  /**
   * 构建"给模型看"的技能列表（进 system prompt 的 skillsList 来源）：
   * 过滤掉 disableModelInvocation 为 true 的技能，使模型不会主动发现/调用它们
   * （它们仍可被用户通过 /<name> 斜杠调用）。映射成 {name, description}。
   */
  modelVisibleList(): Array<{ name: string; description: string }> {
    return this.getAll()
      .filter((s) => s.disableModelInvocation !== true)
      .map((s) => ({ name: s.source === "plugin" && s.commandName ? s.commandName : s.name, description: s.description }));
  }
}

/**
 * 技能加载器，负责从文件系统读取 Markdown 文件并加载到注册表中。
 */
export class SkillLoader {
  private registry: SkillRegistry;

  /**
   * 创建 SkillLoader 实例。
   * @param registry - 用于注册加载后技能的 SkillRegistry 实例。
   */
  constructor(registry: SkillRegistry, private readonly strictReads = false) {
    this.registry = registry;
  }

  /**
   * 从单个 Markdown 文件加载技能定义，并自动注册到注册表中。
   * @param filePath - Markdown 文件的路径。
   * @returns 如果加载成功则返回 SkillDefinition，否则返回 undefined。
   */
  async loadFromMarkdown(
    filePath: string,
    options: SkillMarkdownLoadOptions = {},
  ): Promise<SkillDefinition | undefined> {
    const content = await this.readFile(filePath);
    if (!content) return undefined;

    const skill = this.parseMarkdown(filePath, content, options);
    if (skill) {
      this.registry.register(skill);
    }
    return skill;
  }

  /**
   * 从指定目录加载所有 Markdown 文件作为技能。
   * @param dirPath - 要扫描的目录路径。
   * @param recursive - 是否递归扫描子目录，默认为 false。
   * @returns 加载成功的技能定义数组。
   */
  async loadFromDirectory(
    dirPath: string,
    recursiveOrOptions?: boolean | SkillDirectoryLoadOptions
  ): Promise<SkillDefinition[]> {
    const options: SkillDirectoryLoadOptions =
      typeof recursiveOrOptions === "boolean"
        ? { recursive: recursiveOrOptions }
        : recursiveOrOptions ?? {};
    const files = await this.discoverMarkdownFiles(dirPath, options.recursive);
    const skills: SkillDefinition[] = [];
    for (const file of files) {
      const skill = await this.loadFromMarkdown(file, options);
      if (skill) skills.push(skill);
    }
    return skills;
  }

  /**
   * 解析 Markdown 内容并构建 SkillDefinition 对象。
   * @param filePath - 文件路径，用于生成默认名称。
   * @param content - 文件内容字符串。
   * @returns 构建好的 SkillDefinition 对象。
   */
  private parseMarkdown(
    filePath: string,
    content: string,
    options: SkillMarkdownLoadOptions = {},
  ): SkillDefinition {
    const defaultName = this.pathToName(filePath);
    const meta = parseSkillMarkdown(defaultName, content);
    return {
      name: meta.name,
      description: meta.description,
      content,
      path: filePath,
      ...(options.source !== undefined ? { source: options.source } : {}),
      userInvocable: meta.userInvocable,
      disableModelInvocation: meta.disableModelInvocation,
      ...(meta.model !== undefined ? { model: meta.model } : {}),
      ...(meta.argumentHint !== undefined ? { argumentHint: meta.argumentHint } : {}),
      ...(meta.commandName !== undefined ? { commandName: meta.commandName } : {}),
      ...(meta.displayName !== undefined ? { displayName: meta.displayName } : {}),
    };
  }

  /**
   * 从文件路径中提取默认技能名称。
   *
   * 普通 Markdown 文件使用文件名：`skills/review.md` → `review`。
   * 目录型技能使用目录名：`skills/review/SKILL.md` → `review`。
   */
  private pathToName(filePath: string): string {
    if (basename(filePath).toLowerCase() === "skill.md") {
      return basename(dirname(filePath));
    }
    return basename(filePath, ".md");
  }

  /**
   * 异步读取文件内容。
   * @param path - 文件路径。
   * @returns 文件内容的 UTF-8 字符串，如果读取失败则返回 undefined。
   */
  async readFile(path: string): Promise<string | undefined> {
    try {
      return await readFile(path, "utf-8");
    } catch (error) {
      this.checkReadError(error);
      return undefined;
    }
  }

  /**
   * 发现指定目录下的技能 Markdown 文件。
   *
   * 支持两种布局：
   * - `skills/foo.md`
   * - `skills/foo/SKILL.md`
   *
   * recursive=true 时只把子目录里的 `SKILL.md` 视为技能入口，避免把
   * `references/*.md`、`docs/*.md` 之类辅助文档误注册成技能。
   *
   * @param dirPath - 要扫描的目录路径。
   * @param recursive - 是否扫描子目录中的 SKILL.md。
   * @returns 找到的 Markdown 文件路径数组，已排序。
   */
  async discoverMarkdownFiles(
    dirPath: string,
    recursive?: boolean
  ): Promise<string[]> {
    try {
      const resolvedDir = resolve(dirPath);
      const entries = await readdir(dirPath, { withFileTypes: true });
      const files: string[] = [];
      for (const entry of entries) {
        const full = join(dirPath, entry.name);
        // 路径穿越防护：确保解析后的路径在 dirPath 内（防止 symlink 或 .. 逃逸）。
        const resolvedFull = resolve(full);
        if (!resolvedFull.startsWith(resolvedDir + sep)) continue;
        if (entry.isFile() && entry.name.endsWith(".md")) {
          files.push(full);
        } else if (recursive && entry.isDirectory()) {
          const nestedEntries = await this.discoverMarkdownFiles(full, false);
          files.push(...nestedEntries.filter((file) => basename(file).toLowerCase() === "skill.md"));
          if (!nestedEntries.some((file) => basename(file).toLowerCase() === "skill.md")) {
            files.push(...await this.discoverSkillEntryFiles(full, resolvedDir));
          }
        }
      }
      return files.sort();
    } catch (error) {
      this.checkReadError(error);
      return [];
    }
  }

  private async discoverSkillEntryFiles(dirPath: string, rootDir: string): Promise<string[]> {
    try {
      const entries = await readdir(dirPath, { withFileTypes: true });
      const files: string[] = [];
      for (const entry of entries) {
        const full = join(dirPath, entry.name);
        const resolvedFull = resolve(full);
        if (!resolvedFull.startsWith(rootDir + sep)) continue;
        if (entry.isFile() && entry.name.toLowerCase() === "skill.md") {
          files.push(full);
        } else if (entry.isDirectory()) {
          files.push(...await this.discoverSkillEntryFiles(full, rootDir));
        }
      }
      return files.sort();
    } catch (error) {
      this.checkReadError(error);
      return [];
    }
  }

  private checkReadError(error: unknown): void {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (this.strictReads && code !== "ENOENT" && code !== "ENOTDIR") throw error;
  }
}

/** Rebuild a registry from immutable sources so removed filesystem Skills disappear. */
export async function createSkillRegistrySnapshot(
  options: CreateSkillRegistrySnapshotOptions = {},
): Promise<SkillRegistry> {
  const registry = new SkillRegistry();
  const bundled = options.bundled ?? true;
  if (bundled === true) {
    registry.registerBundled();
  } else if (bundled !== false) {
    for (const skill of bundled) registry.register(skill);
  }
  for (const skill of options.baseline ?? []) registry.register(skill);
  for (const skill of options.plugins ?? []) registry.register(skill);

  const loader = new SkillLoader(registry, options.strictReads);
  for (const directory of uniqueDirectories([
    ...(options.userDirs ?? []),
    ...(options.userDir ? [options.userDir] : []),
  ])) {
    await loader.loadFromDirectory(directory, {
      source: "user",
      recursive: true,
    });
  }
  for (const directory of options.projectDirs ?? []) {
    await loader.loadFromDirectory(directory, {
      source: "project",
      recursive: true,
    });
  }
  return registry;
}

export function standardUserSkillDirs(homeDir = homedir()): string[] {
  return [
    join(homeDir, ".agents", "skills"),
    join(homeDir, ".config", "agents", "skills"),
  ];
}

function uniqueDirectories(directories: readonly string[]): string[] {
  const seen = new Set<string>();
  const output: string[] = [];
  for (let index = directories.length - 1; index >= 0; index -= 1) {
    const directory = resolve(directories[index]!);
    const key = process.platform === "win32" ? directory.toLowerCase() : directory;
    if (seen.has(key)) continue;
    seen.add(key);
    output.unshift(directory);
  }
  return output;
}

/**
 * 从 cwd 向上遍历到 git-root，收集每一层的 project skill 目录。
 * 返回的目录列表按"低优先级在前、高优先级在后"排序（root 先、cwd 后），
 * 调用方按顺序加载时，cwd 层技能会覆盖 git-root 层的同名技能。
 *
 * 每层收集顺序：.agents/skills → .vykor/skills。
 *
 * 若祖先链上没有 `.git`，只扫描 cwd 自身。宿主登记的项目根可作为低优先级来源，
 * 支持工作树与其所属项目分离的会话。个人技能目录始终排除。
 */
export async function findProjectSkillDirs(cwd: string, projectRoot?: string): Promise<string[]> {
  const levels: string[] = [];
  let current = resolve(cwd);
  let foundGitRoot = false;

  while (true) {
    levels.push(current);
    // 遇到 .git 目录/文件即停止（git-root 标志）。
    try {
      await stat(join(current, ".git"));
      foundGitRoot = true;
      break;
    } catch {}
    const parent = dirname(current);
    if (parent === current) break; // 到达文件系统根
    current = parent;
  }

  // 无 git-root 时不是项目树：只保留 cwd，不要扫到家目录/盘符根。
  const orderedLevels = foundGitRoot ? levels.reverse() : [resolve(cwd)];
  if (projectRoot) {
    const rootKey = normalizePathKey(projectRoot);
    if (!orderedLevels.some((level) => normalizePathKey(level) === rootKey)) {
      orderedLevels.unshift(resolve(projectRoot));
    }
  }
  const excluded = personalSkillDirectories();

  const dirs: string[] = [];
  for (const level of orderedLevels) {
    for (const dir of [
      join(level, ".agents", "skills"),
      join(level, ".vykor", "skills"),
    ]) {
      if (excluded.has(normalizePathKey(dir))) continue;
      dirs.push(dir);
    }
  }
  return dirs;
}

/** 与 user 源加载路径对齐；这些目录绝不能再被标成 project。 */
function personalSkillDirectories(): Set<string> {
  const home = homedir();
  return new Set(
    [
      getSkillsDir(),
      join(home, ".agents", "skills"),
      join(home, ".config", "agents", "skills"),
    ].map(normalizePathKey),
  );
}

function normalizePathKey(pathValue: string): string {
  const resolved = resolve(pathValue);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}
