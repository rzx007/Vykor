import type { ShellDescriptor } from "./shell-descriptor.js";

export type ExecutionEnvironmentKind = "local" | "wsl";

export interface WorkspaceBinding {
  kind: ExecutionEnvironmentKind;
  hostRoot: string;
  executionRoot: string;
}

export type EnvironmentPathOperation = "read" | "write" | "execute";
export type EnvironmentMountMode = "ro" | "rw";

export interface EnvironmentMount {
  path: string;
  mode: EnvironmentMountMode;
  purpose: "workspace" | "user_skills" | string;
}

export interface ResolvedEnvironmentPath {
  executionPath: string;
  hostPath?: string;
  mountPurpose: "workspace" | "user_skills" | "unmounted";
  mountMode?: EnvironmentMountMode;
}

export interface EffectiveEnvironmentInfo {
  kind: ExecutionEnvironmentKind;
  hostOs: string;
  executionOs: string;
  shell: string;
  /** User account's default shell when known; shellDescriptor identifies the actual executor. */
  userShell?: string;
  shellDialect: "powershell" | "cmd" | "posix";
  pathStyle: "windows" | "posix";
  cwd: string;
  homeDir: string;
  tempDir: string;
  mounts: EnvironmentMount[];
  networkMode: string;
  git?: { repository: boolean; branch?: string };
  limitations: string[];
  shellDescriptor: ShellDescriptor;
}

export interface EnvironmentProcessResult {
  exitCode: number | null;
  signal?: string;
}

export interface EnvironmentProcess {
  readonly pid?: number;
  write(data: string | Uint8Array): void;
  end(): void;
  onOutput(listener: (chunk: Uint8Array) => void): () => void;
  onErrorOutput?(listener: (chunk: Uint8Array) => void): () => void;
  wait(): Promise<EnvironmentProcessResult>;
  /** Confirms process closure even when reading the command result fails. */
  waitForClose?(): Promise<void>;
  signal(signal: "interrupt" | "terminate"): Promise<void>;
}

export interface EnvironmentProcessOptions {
  cwd?: string;
  /** Host-authorized external cwd for this one shell launch. */
  approvedExecutionCwd?: string;
  env?: Record<string, string>;
  owner?: EnvironmentExecutionOwner;
  signal?: AbortSignal;
}

export interface EnvironmentExecutionOwner {
  kind: "agent" | "terminal" | "background" | "hook" | "mcp";
  id: string;
}

export interface EnvironmentProcessExecutor {
  execShell(
    command: string,
    options?: EnvironmentProcessOptions,
  ): Promise<EnvironmentProcess>;
  execProcess(
    argv: string[],
    options?: EnvironmentProcessOptions,
  ): Promise<EnvironmentProcess>;
}

export interface EnvironmentTerminalPrepareOptions {
  cwd?: string;
  shell?: string;
  shellArgs?: string[];
  env?: Record<string, string>;
  owner?: EnvironmentExecutionOwner;
  cols: number;
  rows: number;
}

export interface EnvironmentPtyTarget {
  command: string;
  args: string[];
  hostCwd: string;
  executionCwd: string;
  shell: string;
  environmentKind?: "native" | "wsl";
  distribution?: string;
  env?: Record<string, string>;
  resize?(cols: number, rows: number): Promise<void>;
  signal(signal: "interrupt" | "terminate"): Promise<void>;
  close(): Promise<void>;
}

export interface EnvironmentTerminalFactory {
  prepare(input: EnvironmentTerminalPrepareOptions): Promise<EnvironmentPtyTarget>;
}

export interface EnvironmentFileStat {
  isFile: boolean;
  isDirectory: boolean;
  isSymbolicLink?: boolean;
  sizeBytes?: number;
  /** Unix timestamp in milliseconds. */
  modifiedAt?: number;
}

export interface EnvironmentReadBytesOptions {
  /** Return at most this many bytes; omitted means read the whole file. */
  maxBytes?: number;
  signal?: AbortSignal;
}

/** One opened regular file. The path and metadata describe this object, not a later pathname lookup. */
export interface EnvironmentFileReader {
  canonicalPath: string;
  stat: EnvironmentFileStat;
  /** Consume one bounded read. A reader must not be reused after reading starts. */
  readBytes(options: { maxBytes: number; signal?: AbortSignal }): Promise<Uint8Array>;
  /** Idempotent; wait for I/O cleanup. Read/startup errors are reported by openRead/readBytes. */
  close(): Promise<void>;
}

export interface EnvironmentFileEntry {
  name: string;
  isDirectory: boolean;
}

export interface EnvironmentDirectoryScanOptions {
  /** Return at most this many entries, with one truncation lookahead. Fixed I/O buffering is allowed. */
  maxEntries: number;
  signal?: AbortSignal;
}

export interface EnvironmentDirectoryScanResult {
  /** Filesystem order; a partial scan does not establish global directory ordering. */
  entries: EnvironmentFileEntry[];
  truncated: boolean;
}

export interface EnvironmentGrepOptions {
  include?: string;
  caseSensitive: boolean;
  limit: number;
  maxBytes?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface EnvironmentGrepResult {
  matches: string[];
  /** More matches exist, or a line/output budget prevented a complete search. */
  truncated: boolean;
}

export interface EnvironmentFileSystem {
  /** Hold across the complete read/plan/check/mutate transaction, including actual I/O settlement.
   * Paths are resolved execution paths. Implementations must coordinate across sessions/instances;
   * cancellation may stop waiting but must not release an active transaction early.
   */
  withMutationLock?<T>(paths: readonly string[], work: () => Promise<T>, signal?: AbortSignal): Promise<T>;
  /** No pathname fallback: implementations unable to identify the held object must fail closed. */
  openRead?(path: string, signal?: AbortSignal): Promise<EnvironmentFileReader>;
  stat(path: string, signal?: AbortSignal): Promise<EnvironmentFileStat>;
  listDir(path: string, signal?: AbortSignal): Promise<EnvironmentFileEntry[]>;
  /** Bounded enumeration; optional for existing environments. Never substitute an unbounded list. */
  scanDirectory?(path: string, options: EnvironmentDirectoryScanOptions): Promise<EnvironmentDirectoryScanResult>;
  readText(path: string): Promise<string>;
  readBytes(path: string, options?: EnvironmentReadBytesOptions): Promise<Uint8Array>;
  writeText(path: string, content: string): Promise<void>;
  writeBytes(path: string, content: Uint8Array): Promise<void>;
  /** Publish complete bytes only if the target does not exist; never overwrite or expose a partial target. */
  createBytesExclusive?(path: string, content: Uint8Array): Promise<void>;
  createTextExclusive(path: string, content: string): Promise<void>;
  writeTextAtomic(path: string, content: string): Promise<void>;
  removeFile(path: string): Promise<void>;
  glob(basePath: string, pattern: string, limit: number): Promise<string[]>;
  grep(
    basePath: string,
    pattern: string,
    options: EnvironmentGrepOptions,
  ): Promise<EnvironmentGrepResult>;
}

export interface EnvironmentPathResolver {
  /** Resolve existing paths and links in the execution environment's filesystem. */
  canonicalize?(path: string, signal?: AbortSignal): Promise<string>;
  resolve(
    path: string,
    operation: EnvironmentPathOperation,
  ): Promise<ResolvedEnvironmentPath>;
  presentHostPath(path: string): string | undefined;
  toHostPath(path: string): string | undefined;
}

export interface ExecutionEnvironmentHandle {
  readonly info: EffectiveEnvironmentInfo;
  readonly workspace: WorkspaceBinding;
  readonly process: EnvironmentProcessExecutor;
  readonly terminal: EnvironmentTerminalFactory;
  readonly files: EnvironmentFileSystem;
  readonly paths: EnvironmentPathResolver;
  /** Copy one invocation's process policy; false restores the configured baseline. */
  withFullAccess?(enabled: boolean): ExecutionEnvironmentHandle;
  release(): Promise<void>;
}

export type ExecutionEnvironmentConsumerKind = "agent" | "terminal" | "background";

export interface ExecutionEnvironmentConsumer {
  kind: ExecutionEnvironmentConsumerKind;
  id: string;
}

export type ToolExecutionDomain = "environment" | "control_plane";

export function createWorkspaceBinding(
  binding: WorkspaceBinding,
): WorkspaceBinding {
  if (!binding.hostRoot.trim() || !binding.executionRoot.trim()) {
    throw new Error("Workspace roots must be non-empty");
  }
  if (binding.kind === "wsl") {
    if (
      !binding.executionRoot.startsWith("/") ||
      binding.executionRoot.includes("\\")
    ) {
      throw new Error(
        "WSL execution root must be an absolute POSIX path",
      );
    }
  } else if (
    comparableLocalPath(binding.hostRoot) !==
      comparableLocalPath(binding.executionRoot)
  ) {
    throw new Error("Local workspace roots must match");
  }
  return { ...binding };
}

function comparableLocalPath(path: string): string {
  const trimmed = path.trim().replace(/[\\/]+$/, "");
  return /^[a-zA-Z]:[\\/]/.test(trimmed)
    ? trimmed.replace(/\\/g, "/").toLowerCase()
    : trimmed;
}
