import { lstat, readFile, readdir } from "node:fs/promises";
import { dirname, isAbsolute, join, posix, relative, sep } from "node:path";
import type { ManagedGitWorktree, ProjectRecord, SessionRecord } from "@vykor/domain-contracts/sessions";
import { ORDINARY_PROMPT_ID_PATTERN } from "@vykor/domain-contracts/inputs";
import { hostPathToWslPath } from "@vykor/sandbox";
import type { SessionWorktreeCleanupState } from "@vykor/services";
import { ApplicationError } from "../../shared/application-error.js";
import { isRecord, jsonEqual } from "../support.js";
import {
  matchesWorktreeDirectoryIdentity, ordinaryWorktreePath, readWorktreeDirectoryIdentity, verifyOrdinaryDirectory,
  type WorktreeDirectoryIdentity,
} from "./ordinary-workspace.js";
import { runWorkspaceGit, type WorkspaceGitEnvironment } from "./workspace-git.js";

export interface TaskWorktreeScope {
  allowsProject(id: string): boolean;
  assertCurrent(): void;
}

interface TaskWorktreeOptions {
  dataRoot: string;
  legacySettingsPath: string;
  assertReady(): void;
  listSessions(): SessionRecord[];
  getSession(id: string): SessionRecord | undefined;
  project(id: string): ProjectRecord | undefined;
  creation(id: string): { completed: boolean; cwd: string; projectPath: string | null; settingsJson: string } | undefined;
  busy(session: SessionRecord): boolean;
  enter(session: SessionRecord, isIdle: () => boolean): { release(): void } | undefined;
  readState(sessionId: string): SessionWorktreeCleanupState | undefined;
  recordState(sessionId: string, state: SessionWorktreeCleanupState): void;
  finish(sessionId: string, state: SessionWorktreeCleanupState): void;
}

interface Worktree {
  session: SessionRecord;
  project: ProjectRecord;
  state: SessionWorktreeCleanupState;
  saved?: SessionWorktreeCleanupState;
  baseCommit: string;
  managedRoot: string;
  environment: WorkspaceGitEnvironment;
  directoryIdentity?: WorktreeDirectoryIdentity;
  relocated?: boolean;
  previouslyRemoved: boolean;
}

const gitCommit = /^[a-f0-9]{40,64}$/;

export class TaskWorktreeService {
  constructor(private readonly options: TaskWorktreeOptions) {}

  async reviewTarget(session: SessionRecord, project: ProjectRecord) {
    if (session.parentId || session.storage === "memory" || session.projectId !== project.id) return;
    const tree = this.readWorktree(session, project, await this.legacyRecords(), this.options.readState(session.id));
    if (!tree || tree.previouslyRemoved || tree.state.missing) return;
    const identity = await readWorktreeDirectoryIdentity(tree.state.path);
    if (!identity || [tree.directoryIdentity, tree.state.identity].some(original =>
      original && !matchesWorktreeDirectoryIdentity(original, identity))) return;
    await this.verifyGitRegistration(tree);
    return { path: tree.state.path, environment: tree.environment };
  }

  async list(scope?: TaskWorktreeScope): Promise<ManagedGitWorktree[]> {
    this.options.assertReady();
    scope?.assertCurrent();
    const { worktrees, displayOnly } = await this.records(scope);
    const items = await Promise.all(worktrees.map(async tree => {
      const { item } = await this.inspect(tree);
      if (item.dirty !== null && !item.directoryRemoved) item.bytes = await directoryBytes(item.path).catch(() => null);
      return item;
    }));
    scope?.assertCurrent();
    return [...items, ...displayOnly];
  }

  async setDisposable(id: string, disposable: boolean, scope?: TaskWorktreeScope): Promise<void> {
    if (typeof disposable !== "boolean") throw new ApplicationError(400, "无效的目录标记。");
    const tree = await this.target(id, scope);
    if (!tree) throw notFound();
    const lease = this.enter(tree);
    try {
      const { item } = await this.inspect(tree);
      if (item.active || item.dirty !== false || item.directoryRemoved)
        throw new ApplicationError(409, "只能标记验证过、已结束且无未提交改动的管理目录。");
      this.assertCurrent(tree, scope);
      this.options.recordState(tree.session.id, { ...tree.state, disposable });
    } finally {
      lease.release();
    }
  }

  async cleanup(id: string, scope?: TaskWorktreeScope): Promise<{ removed: true }> {
    const tree = await this.target(id, scope);
    if (!tree) return { removed: true };
    const lease = this.enter(tree);
    try {
      const { item, identity, head } = await this.inspect(tree);
      if (!item.cleanupAllowed) throw new ApplicationError(409, item.reason ?? "无法核对独立工作目录。");
      this.assertCurrent(tree, scope);
      const state = { ...tree.state, status: "removing" as const, ...(identity && { identity }) };
      if (!item.directoryRemoved && identity) {
        await this.verifyGitRegistration(tree);
        const actualHead = await this.git(tree, ["rev-parse", "HEAD"], tree.state.path);
        if (actualHead !== head) throw new ApplicationError(409, "目录的提交已变化，请重新核对。");
        await verifyOrdinaryDirectory(tree.project.path);
        await verifyOrdinaryDirectory(tree.state.path);
        const current = await readWorktreeDirectoryIdentity(tree.state.path);
        if (!current || !matchesWorktreeDirectoryIdentity(identity, current))
          throw new ApplicationError(409, "独立工作目录已被替换，请重新核对。");
        this.assertCurrent(tree, scope);
        // Preserve the original directory identity across a daemon restart after dispatch.
        this.options.recordState(tree.session.id, state);
        const path = gitPath(tree.state.path, tree.environment);
        const result = await runWorkspaceGit(["worktree", "remove", "--", path], tree.project.path, tree.environment);
        if (await readWorktreeDirectoryIdentity(tree.state.path)) {
          throw new ApplicationError(409, result.code === 0
            ? "Git 返回后目录仍然存在，请核对原目录。"
            : "Git 未移除原目录，请核对未提交改动和当前仓库状态。");
        }
      }
      // The accepted Git effect is settled even if the page disconnected meanwhile.
      try {
        if (!state.missing) this.options.recordState(tree.session.id, { ...state, missing: true });
        state.missing = true;
        this.options.finish(tree.session.id, state);
      } catch (error) {
        throw new ApplicationError(409, `目录已移除，原会话绑定待核对。重新读取状态后可刷新绑定：${error instanceof Error ? error.message : String(error)}`);
      }
      return { removed: true };
    } finally {
      lease.release();
    }
  }

  private async target(id: string, scope?: TaskWorktreeScope): Promise<Worktree | undefined> {
    this.options.assertReady();
    scope?.assertCurrent();
    if (!id || id.length > 256 || /[\x00-\x1f]/.test(id)) throw new ApplicationError(400, "需要有效的独立目录编号。");
    const { worktrees, completed } = await this.records(scope);
    scope?.assertCurrent();
    const matches = worktrees.filter(tree => tree.state.id === id);
    if (matches.length > 1) throw new ApplicationError(409, "独立工作目录编号冲突。");
    if (matches[0]) return matches[0];
    if (completed.has(id)) return undefined;
    throw notFound();
  }

  private async records(scope?: TaskWorktreeScope) {
    const legacy = await this.legacyRecords();
    const worktrees: Worktree[] = [];
    const completed = new Set<string>();
    for (const session of this.options.listSessions()) {
      if (session.parentId || session.storage === "memory" || !session.projectId ||
          scope && !scope.allowsProject(session.projectId)) continue;
      const project = this.options.project(session.projectId);
      if (!project) continue;
      const state = this.options.readState(session.id);
      const desktop = session.metadata.desktop;
      const binding = isRecord(desktop) ? desktop.worktree : undefined;
      if (!binding && state?.status === "removed") {
        completed.add(state.id);
        continue;
      }
      const tree = this.readWorktree(session, project, legacy, state);
      if (tree) worktrees.push(tree);
    }
    const seen = new Set([...completed, ...worktrees.map(tree => tree.state.id)]);
    const displayOnly = legacy.flatMap(row => {
      if (typeof row.id !== "string" || seen.has(row.id)) return [];
      const item = this.legacyPreview(row, scope);
      if (!item) return [];
      seen.add(item.id);
      return [item];
    });
    return { worktrees, completed, displayOnly };
  }

  private async legacyRecords(): Promise<Record<string, unknown>[]> {
    try {
      const file: unknown = JSON.parse(await readFile(this.options.legacySettingsPath, "utf8"));
      if (isRecord(file) && file.version === 1 && Array.isArray(file.worktrees))
        return file.worktrees.filter(isRecord);
    } catch {
      // Legacy desktop rows are optional. Unreadable data never authorizes a deletion.
    }
    return [];
  }

  private readWorktree(
    session: SessionRecord, project: ProjectRecord, legacy: Record<string, unknown>[],
    saved: SessionWorktreeCleanupState | undefined,
  ): Worktree | undefined {
    const desktop = session.metadata.desktop;
    if (!isRecord(desktop) || typeof desktop.settingsRoot !== "string" || !isAbsolute(desktop.settingsRoot) ||
        !samePath(desktop.settingsRoot, project.path)) return;
    const binding = desktop.worktree;
    if (!isRecord(binding) || typeof binding.id !== "string" || !binding.id ||
        typeof binding.branch !== "string" || !binding.branch || typeof binding.path !== "string" ||
        !isAbsolute(binding.path) || binding.path.includes("\0") || !samePath(binding.path, session.cwd)) return;
    const { id, path, branch } = binding;
    const candidates = legacy.filter(row => row.id === id && row.sessionId === session.id && row.projectId === project.id &&
      row.branch === branch && typeof row.path === "string" && samePath(row.path, path) &&
      typeof row.projectPath === "string" && samePath(row.projectPath, project.path));
    const old = candidates.length === 1 ? candidates[0] : undefined;
    const existingState = saved?.id === id && saved.path === path && saved.branch === branch ? saved : undefined;
    if (saved?.id === id && !existingState) return;
    const state = existingState ?? { id, path, branch, disposable: old?.disposable === true, status: "ready" as const };
    if (state.status === "removed") return;
    if (binding.managedByDaemon === true) {
      const plan = this.options.creation(session.id);
      if (!ORDINARY_PROMPT_ID_PATTERN.test(session.id) || id !== session.id || branch !== `worktree-${id}` ||
          !plan?.completed || !samePath(plan.cwd, path) || !plan.projectPath || !samePath(plan.projectPath, project.path) ||
          typeof binding.baseCommit !== "string" || !gitCommit.test(binding.baseCommit)) return;
      let settings: unknown;
      try { settings = JSON.parse(plan.settingsJson); } catch { return; }
      if (!isRecord(settings) || settings.baseCommit !== binding.baseCommit) return;
      const environment = readEnvironment(settings.environment);
      if (!environment || !sameEnvironment(environment, readEnvironment(binding.environment))) return;
      const directoryIdentity = parseIdentity(binding.directoryIdentity);
      if (binding.directoryIdentity !== undefined && !directoryIdentity) return;
      const managedRoot = join(this.options.dataRoot, "worktrees");
      if (!inside(managedRoot, path)) return;
      const relocated = binding.relocated === true &&
        /^[a-f0-9]{12}$/.test(relative(managedRoot, dirname(path))) && relative(dirname(path), path) === id;
      return { session, project, state, saved, baseCommit: binding.baseCommit, managedRoot, environment, directoryIdentity, relocated,
        previouslyRemoved: typeof old?.directoryRemovedAt === "number" };
    }
    if (!old || !this.legacyPreview(old) || typeof old.baseCommit !== "string" || !gitCommit.test(old.baseCommit) ||
        old.slug !== `task-${id}` || relative(dirname(path), path) !== old.slug) return;
    const managedRoot = join(this.options.dataRoot, "worktrees");
    const environment = readEnvironment({ kind: old.environment ?? "native", distribution: old.distribution });
    if (!environment) return;
    return { session, project, state, saved, baseCommit: old.baseCommit, managedRoot, environment,
      previouslyRemoved: typeof old.directoryRemovedAt === "number" };
  }

  private legacyPreview(row: Record<string, unknown>, scope?: TaskWorktreeScope): ManagedGitWorktree | undefined {
    if (typeof row.id !== "string" || !row.id || typeof row.projectId !== "string" ||
        typeof row.projectPath !== "string" || typeof row.path !== "string" || !isAbsolute(row.path) || row.path.includes("\0") ||
        typeof row.branch !== "string" || !row.branch ||
        typeof row.configDir !== "string" || !samePath(row.configDir, this.options.dataRoot) ||
        !inside(join(this.options.dataRoot, "worktrees"), row.path) ||
        scope && !scope.allowsProject(row.projectId)) return;
    const project = this.options.project(row.projectId);
    if (!project || !samePath(project.path, row.projectPath)) return;
    return {
      id: row.id, projectId: project.id, projectPath: project.path, path: row.path, branch: row.branch,
      bytes: null, dirty: null, active: true, preserved: false, disposable: false, cleanupAllowed: false,
      reason: "旧登记缺少可核实的原会话绑定，仅显示目录。",
    };
  }

  private enter(tree: Worktree) {
    if (this.active(tree.session)) throw new ApplicationError(409, "会话尚未归档，或仍有项目、任务或终端使用独立工作目录。");
    const lease = this.options.enter(tree.session, () => !this.active(tree.session));
    if (!lease) throw new ApplicationError(409, "后台仍有其他工作，暂时不能开始清理。");
    return lease;
  }

  private active(session: SessionRecord): boolean {
    return session.status !== "archived" || this.options.busy(session);
  }

  private assertCurrent(tree: Worktree, scope?: TaskWorktreeScope): void {
    this.options.assertReady();
    scope?.assertCurrent();
    const current = this.options.getSession(tree.session.id);
    const desktop = current?.metadata.desktop;
    const binding = isRecord(desktop) ? desktop.worktree : undefined;
    const project = this.options.project(tree.project.id);
    if (!current || current.projectId !== tree.project.id || !samePath(current.cwd, tree.state.path) ||
        !project || !samePath(project.path, tree.project.path) || !isRecord(binding) ||
        binding.id !== tree.state.id || binding.path !== tree.state.path || binding.branch !== tree.state.branch ||
        !jsonEqual(this.options.readState(current.id), tree.saved) ||
        scope && !scope.allowsProject(project.id) || this.active(current))
      throw new ApplicationError(409, "会话、项目或独立目录的原绑定已变化。");
  }

  private async inspect(tree: Worktree): Promise<{ item: ManagedGitWorktree; identity?: WorktreeDirectoryIdentity; head?: string }> {
    const { path, id, branch, disposable } = tree.state;
    const active = this.active(tree.session);
    const item: ManagedGitWorktree = {
      id, path, branch, disposable, active, projectId: tree.project.id, projectPath: tree.project.path,
      sessionId: tree.session.id, task: tree.session.title || tree.session.id, bytes: null,
      dirty: null, preserved: false, cleanupAllowed: false,
    };
    try {
      const identity = await readWorktreeDirectoryIdentity(path);
      if (!identity) {
        Object.assign(item, {
          dirty: false, preserved: false, directoryRemoved: true, bytes: 0, cleanupAllowed: !active,
          reason: active ? "目录已不存在，但会话尚未结束。" : "目录已清理，可刷新原会话绑定。",
        });
        return { item };
      }
      if (tree.previouslyRemoved || tree.state.missing ||
          tree.state.identity && !matchesWorktreeDirectoryIdentity(tree.state.identity, identity) ||
          tree.directoryIdentity && !matchesWorktreeDirectoryIdentity(tree.directoryIdentity, identity))
        throw new Error("已清理或待核对的目录重新出现，保留原绑定。");
      if (inside(tree.project.path, path) || inside(path, tree.project.path) || samePath(tree.project.path, path))
        throw new Error("独立目录与项目目录重叠，禁止清理。");
      if (!tree.relocated && tree.session.id === id && branch === `worktree-${id}` &&
          ordinaryWorktreePath(tree.project.path, this.options.dataRoot, id) !== path)
        throw new Error("独立工作目录与原创建位置不一致。");
      await this.verifyGitRegistration(tree);
      const [dirty, head] = await Promise.all([
        this.git(tree, ["status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"], path),
        this.git(tree, ["rev-parse", "HEAD"], path),
      ]);
      if (!gitCommit.test(head)) throw new Error("无法核对独立工作目录的提交。");
      const refs = head === tree.baseCommit ? "" : await this.git(tree,
        ["for-each-ref", `--contains=${head}`, "--format=%(refname)", "refs/heads", "refs/remotes"]);
      item.dirty = dirty !== "";
      item.preserved = head === tree.baseCommit ||
        refs.split(/\r?\n/).some(ref => ref && ref !== `refs/heads/${branch}`);
      item.cleanupAllowed = !active && !item.dirty && (item.preserved || disposable);
      item.reason = active ? "会话尚未归档，或仍有项目、任务或终端使用独立工作目录。"
        : item.dirty ? "目录包含未提交改动。"
          : !item.cleanupAllowed ? "成果尚未合并或明确允许删除。" : "可以安全清理。";
      return { item, identity, head };
    } catch (error) {
      item.reason = error instanceof Error ? error.message : String(error);
      return { item };
    }
  }

  private async verifyGitRegistration(tree: Worktree): Promise<void> {
    const { path, branch } = tree.state;
    await verifyOrdinaryDirectory(tree.project.path);
    await verifyOrdinaryDirectory(tree.managedRoot);
    await verifyOrdinaryDirectory(path);
    const commonDir = ["rev-parse", "--path-format=absolute", "--git-common-dir"];
    const [registered, rootTop, worktreeTop, worktreeBranch, rootCommon, worktreeCommon] = await Promise.all([
      this.git(tree, ["worktree", "list", "--porcelain", "-z"]),
      this.git(tree, ["rev-parse", "--show-toplevel"]),
      this.git(tree, ["rev-parse", "--show-toplevel"], path),
      this.git(tree, ["symbolic-ref", "--short", "HEAD"], path),
      this.git(tree, commonDir),
      this.git(tree, commonDir, path),
    ]);
    const sameGitPath = tree.environment.kind === "wsl" ? (a: string, b: string) => posix.normalize(a) === posix.normalize(b) : samePath;
    const actual = gitPath(path, tree.environment);
    const listed = registered.split("\0\0").some(entry => {
      const [directory, ...fields] = entry.split("\0");
      return directory?.startsWith("worktree ") && sameGitPath(directory.slice(9), actual) &&
        fields.includes(`branch refs/heads/${branch}`);
    });
    if (!listed || !sameGitPath(worktreeTop, actual) ||
        !sameGitPath(rootTop, gitPath(tree.project.path, tree.environment)) ||
        !sameGitPath(rootCommon, worktreeCommon) || worktreeBranch !== branch)
      throw new ApplicationError(409, "Git 仓库、目录或分支与原绑定不一致。");
  }

  private async git(tree: Worktree, args: string[], cwd = tree.project.path): Promise<string> {
    const result = await runWorkspaceGit(args, cwd, tree.environment);
    if (result.code !== 0) throw new Error("无法核对独立工作目录的 Git 状态。");
    return result.stdout.trim();
  }
}

function notFound() {
  return new ApplicationError(404, "找不到可核实的独立工作目录。");
}

function readEnvironment(value: unknown): WorkspaceGitEnvironment | undefined {
  if (!isRecord(value) || (value.kind !== "native" && value.kind !== "wsl") ||
      (value.distribution !== undefined && (typeof value.distribution !== "string" || !value.distribution))) return;
  return value.kind === "native" ? { kind: "native" }
    : { kind: "wsl", distribution: value.distribution as string | undefined };
}

function sameEnvironment(a: WorkspaceGitEnvironment, b?: WorkspaceGitEnvironment) {
  return a.kind === b?.kind && a.distribution === b.distribution;
}

function gitPath(path: string, environment: WorkspaceGitEnvironment) {
  return environment.kind === "wsl" ? hostPathToWslPath(path) : path;
}

function samePath(a: string, b: string) {
  return isAbsolute(a) && isAbsolute(b) && relative(a, b) === "";
}

function inside(parent: string, child: string) {
  const value = relative(parent, child);
  return value !== "" && value !== ".." && !value.startsWith(`..${sep}`) && !isAbsolute(value);
}

function parseIdentity(value: unknown): WorktreeDirectoryIdentity | undefined {
  if (!isRecord(value) || typeof value.device !== "string" || typeof value.inode !== "string" ||
      (value.created !== undefined && typeof value.created !== "string")) return;
  return { device: value.device, inode: value.inode, ...(value.created && { created: value.created }) };
}

async function directoryBytes(path: string): Promise<number> {
  let bytes = 0;
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) bytes += await directoryBytes(child);
    else if (entry.isFile()) bytes += (await lstat(child)).size;
  }
  return bytes;
}
