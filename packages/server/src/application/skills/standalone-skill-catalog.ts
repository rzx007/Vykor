import { watch, type FSWatcher } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { getSkillsDir } from "@vykor/host-config";
import { createBundledSkills, findProjectSkillDirs, SkillLoader, SkillRegistry, standardUserSkillDirs, type SkillDefinition } from "@vykor/skills";

interface SkillRoot {
  path: string;
  skills?: readonly SkillDefinition[];
  watchers: FSWatcher[];
  revision: number;
  reading: boolean;
  retry: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

interface WorkspaceScope {
  roots?: readonly { root: SkillRoot; source: "user" | "project" }[];
  published?: { revision: number; skills: readonly SkillDefinition[] };
}

/** One background reader and set of filesystem watches for each actual skill directory. */
export class StandaloneSkillCatalog {
  private readonly roots = new Map<string, SkillRoot>();
  private readonly workspaces = new Map<string, WorkspaceScope>();
  private readonly removedPaths = new Set<string>();
  private readonly personalRoot = getSkillsDir();
  private readonly bundled = createBundledSkills(this.personalRoot);
  private revision = 0;
  private closed = false;

  constructor(private readonly onError: (path: string, error: unknown) => void) {}

  start(cwd: string, projectRoot?: string): void {
    if (this.closed) return;
    const key = workspaceKey(cwd, projectRoot);
    if (this.workspaces.has(key)) return;
    const scope: WorkspaceScope = {};
    this.workspaces.set(key, scope);
    void findProjectSkillDirs(cwd, projectRoot).then(projectDirs => {
      if (this.closed) return;
      const directories = new Map<string, { root: SkillRoot; source: "user" | "project" }>();
      const add = (directory: string, source: "user" | "project") => {
        const root = this.watchRoot(directory);
        directories.delete(pathKey(root.path));
        directories.set(pathKey(root.path), { root, source });
      };
      for (const directory of [...standardUserSkillDirs(), this.personalRoot]) add(directory, "user");
      for (const directory of projectDirs) add(directory, "project");
      scope.roots = [...directories.values()];
    }).catch(error => {
      this.workspaces.delete(key);
      this.onError(cwd, error);
    });
  }

  get(cwd: string, projectRoot?: string, loaded?: readonly SkillDefinition[]): readonly SkillDefinition[] | undefined {
    const scope = this.workspaces.get(workspaceKey(cwd, projectRoot));
    if (!scope?.roots) return;
    const ready = scope.roots.every(({ root }) => root.skills !== undefined);
    if (!ready && !loaded) return;
    if (scope.published?.revision === this.revision) return scope.published.skills;
    const registry = new SkillRegistry();
    for (const skill of this.bundled) registry.register(skill);
    for (const { root, source } of scope.roots) {
      const skills = root.skills ?? loaded!.filter(skill => skill.source !== "bundled" &&
        this.isAvailable(skill) && isWithin(pathKey(skill.path), pathKey(root.path)));
      for (const skill of skills) registry.register({ ...skill, source });
    }
    const skills = registry.getNonPluginSkills();
    if (ready) scope.published = { revision: this.revision, skills };
    return skills;
  }

  changed(path: string, removed = false): void {
    const changedPath = pathKey(resolve(path));
    if (removed) this.removedPaths.add(changedPath);
    for (const root of this.roots.values()) {
      if (!isWithin(changedPath, pathKey(root.path))) continue;
      if (removed && root.skills) {
        root.skills = root.skills.filter(skill => pathKey(skill.path) !== changedPath);
        this.revision += 1;
      }
      this.schedule(root);
    }
  }

  forRun(cwd: string, projectRoot?: string): (loaded: readonly SkillDefinition[]) => readonly SkillDefinition[] {
    return loaded => {
      const skills = this.get(cwd, projectRoot, loaded);
      if (skills) return skills;
      this.start(cwd, projectRoot);
      return loaded.filter(skill => this.isAvailable(skill));
    };
  }

  private isAvailable(skill: SkillDefinition): boolean {
    return !this.removedPaths.has(pathKey(skill.path));
  }

  close(): void {
    this.closed = true;
    for (const root of this.roots.values()) {
      clearTimeout(root.timer);
      for (const watcher of root.watchers) watcher.close();
    }
    this.roots.clear();
    this.workspaces.clear();
    this.removedPaths.clear();
  }

  private watchRoot(directory: string): SkillRoot {
    const path = resolve(directory);
    const key = pathKey(path);
    const existing = this.roots.get(key);
    if (existing) return existing;
    const root: SkillRoot = { path, watchers: [], revision: 0, reading: false, retry: false };
    this.roots.set(key, root);
    this.schedule(root, 0);
    return root;
  }

  private schedule(root: SkillRoot, delay = 45, retry = false): void {
    if (this.closed) return;
    root.revision += 1;
    root.retry = retry;
    clearTimeout(root.timer);
    root.timer = undefined;
    if (root.reading) return;
    root.timer = setTimeout(() => void this.read(root), delay);
    root.timer.unref();
  }

  private async read(root: SkillRoot): Promise<void> {
    root.timer = undefined;
    if (this.closed) return;
    root.reading = true;
    const revision = root.revision;
    const retry = root.retry;
    let failed = false;
    try {
      try {
        await this.attachWatchers(root);
      } catch (error) {
        failed = true;
        if (!this.closed) this.onError(root.path, error);
      }
      if (this.closed) return;
      const loader = new SkillLoader(new SkillRegistry(), true);
      const skills = await loader.loadFromDirectory(root.path, true);
      if (!this.closed && root.revision === revision) {
        root.skills = skills;
        this.revision += 1;
      }
    } catch (error) {
      failed = true;
      if (!this.closed) this.onError(root.path, error);
    } finally {
      root.reading = false;
      if (root.revision !== revision) this.schedule(root);
      else if (failed && !retry) this.schedule(root, 250, true);
    }
  }

  private async attachWatchers(root: SkillRoot): Promise<void> {
    let child = root.path;
    let parent = dirname(child);
    while (!(await isDirectory(parent)) && dirname(parent) !== parent) {
      child = parent;
      parent = dirname(parent);
    }
    if (this.closed) return;
    const next: FSWatcher[] = [];
    const onError = () => this.schedule(root);
    try {
      next.push(watch(parent, { persistent: false }, (_type, filename) => {
        if (!filename || pathKey(filename) === pathKey(basename(child))) this.schedule(root);
      }).on("error", onError));
      const exists = await isDirectory(root.path).catch(() => false);
      const closerParentExists = child !== root.path && await isDirectory(child).catch(() => false);
      if (this.closed) {
        for (const watcher of next) watcher.close();
        return;
      }
      if (exists) next.push(watch(root.path, { recursive: true, persistent: false }, () => this.schedule(root)).on("error", onError));
      if (closerParentExists) this.schedule(root);
    } catch (error) {
      for (const watcher of next) watcher.close();
      throw error;
    }
    for (const watcher of root.watchers) watcher.close();
    root.watchers = next;
  }
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
}

function pathKey(path: string): string {
  return process.platform === "win32" ? path.toLowerCase() : path;
}

function workspaceKey(cwd: string, projectRoot?: string): string {
  return JSON.stringify([pathKey(resolve(cwd)), pathKey(resolve(projectRoot ?? cwd))]);
}

function isWithin(path: string, root: string): boolean {
  const fromRoot = relative(root, path);
  return !isAbsolute(fromRoot) && fromRoot !== ".." && !fromRoot.startsWith(`..${sep}`);
}
