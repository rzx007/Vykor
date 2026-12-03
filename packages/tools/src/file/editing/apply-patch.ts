import type { FileToolHost } from "../../ports/policy.js";
import { createHash } from "node:crypto";
import { applyPatch as applyParsedPatch, parsePatch, type ParsedDiff } from "diff";
import type { ToolContext, ToolDefinition, ToolResult } from "@vykor/agent-contracts";
import { targetProjectInstructions } from "../instructions.js";
import type { EnvironmentPathOperation } from "@vykor/environment";
import { outsideResolvedWorkspacePaths, resolveToolPathInContext } from "../access/environment-path.js";
import { sandboxPathError } from "../access/sandbox-guard.js";
import { isSystemPath } from "../access/file-mutation-guard.js";
import { managedPersistencePathKind } from "../access/managed-persistence-path.js";
import { isFileNotFoundError, fileOperationsFor, type FileOperations } from "../operations.js";
import {
  isDevNullPath,
  normalizePatchPath,
  patchPathIdentity,
  type PatchPathStyle,
} from "./patch-path.js";
import { convertToLineEnding, detectLineEnding, normalizeLineEndings } from "./edit-replacers.js";
import { decodeUtf8Text, isBinaryContent } from "../text-content.js";
import { fileDigest, hostFileFacts } from "../read.js";
import { withFileMutationLock } from "../mutation-lock.js";

export type PatchFailureKind = "invalid_input" | "precondition" | "policy" | "command";

/** ApplyPatch 内部的失败类型，避免靠 message 猜测错误种类。 */
export class PatchToolError extends Error {
  constructor(
    readonly kind: PatchFailureKind,
    message: string,
    readonly recoveryHint?: string,
  ) {
    super(message);
    this.name = "PatchToolError";
  }
}

export type PatchOperation = "create" | "update" | "delete";

export interface PatchChange {
  operation: PatchOperation;
  relativePath: string;
  executionPath: string;
  /** 仅 update/delete：预演时读到的原始字节的 SHA-256。 */
  beforeHash?: string;
  newContent: string;
}

export interface PatchPlan {
  changes: PatchChange[];
}

const UNSUPPORTED_MARKERS: Array<{ pattern: RegExp; label: string }> = [
  { pattern: /^GIT binary patch$/m, label: "GIT binary patch" },
  { pattern: /^Binary files .* differ$/m, label: "Binary files" },
  { pattern: /^rename from /m, label: "rename from" },
  { pattern: /^rename to /m, label: "rename to" },
  { pattern: /^copy from /m, label: "copy from" },
  { pattern: /^copy to /m, label: "copy to" },
  { pattern: /^old mode /m, label: "old mode" },
  { pattern: /^new mode /m, label: "new mode" },
  { pattern: /^new file mode /m, label: "new file mode" },
  { pattern: /^deleted file mode /m, label: "deleted file mode" },
];

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function pathStyle(context: ToolContext): PatchPathStyle {
  return context.environment?.info.pathStyle ?? (process.platform === "win32" ? "windows" : "posix");
}

interface ClassifiedFile {
  operation: PatchOperation;
  relativePath: string;
  file: ParsedDiff;
}

interface ResolvedPatchFile extends ClassifiedFile {
  executionPath: string;
}

function classifyFile(file: ParsedDiff, style: PatchPathStyle): ClassifiedFile {
  if (file.hunks.length === 0) {
    throw new PatchToolError("invalid_input", "Each patched file must contain at least one hunk.");
  }
  const oldName = file.oldFileName;
  const newName = file.newFileName;
  if (oldName === undefined || newName === undefined) {
    throw new PatchToolError("invalid_input", "Patch file section is missing an old or new file name.");
  }

  const oldIsNull = isDevNullPath(oldName);
  const newIsNull = isDevNullPath(newName);
  if (oldIsNull && newIsNull) {
    throw new PatchToolError("invalid_input", "A patch cannot use /dev/null for both sides.");
  }
  if (oldIsNull) {
    return { operation: "create", relativePath: normalizePatchPath(newName, style), file };
  }
  if (newIsNull) {
    return { operation: "delete", relativePath: normalizePatchPath(oldName, style), file };
  }

  const oldPath = normalizePatchPath(oldName, style);
  const newPath = normalizePatchPath(newName, style);
  if (patchPathIdentity(oldPath, style) !== patchPathIdentity(newPath, style)) {
    throw new PatchToolError("invalid_input", `Rename is not supported: ${oldName} -> ${newName}`);
  }
  return { operation: "update", relativePath: newPath, file };
}

function applyOne(body: string, file: ParsedDiff, label: string): string {
  const result = applyParsedPatch(body, file, { fuzzFactor: 0 });
  if (result === false) {
    // 新建补丁应适用于空正文；不成立时是补丁自身错误，不是磁盘内容冲突。
    throw new PatchToolError(isDevNullPath(file.oldFileName ?? "") ? "invalid_input" : "precondition",
      `Patch context does not match the current content: ${label}`);
  }
  return result;
}

async function statExists(operations: FileOperations, executionPath: string): Promise<boolean> {
  try {
    await operations.stat(executionPath);
    return true;
  } catch (error) {
    if (isFileNotFoundError(error)) return false;
    throw error;
  }
}

async function readExisting(
  operations: FileOperations,
  executionPath: string,
  label: string,
): Promise<Uint8Array> {
  try {
    const item = await operations.stat(executionPath);
    if (!item.isFile || item.isSymbolicLink) {
      throw new PatchToolError("precondition", `Patch target is not a regular file: ${label}`);
    }
    return await operations.readBytes(executionPath);
  } catch (error) {
    if (isFileNotFoundError(error)) {
      throw new PatchToolError("precondition", `Patch target does not exist: ${label}`);
    }
    throw error;
  }
}

function decodeOrThrow(bytes: Uint8Array, label: string): string {
  try {
    return decodeUtf8Text(bytes);
  } catch {
    throw new PatchToolError("precondition", `Patch target is not valid UTF-8 text: ${label}`);
  }
}

function validateNewContent(content: string, label: string): string {
  if (isBinaryContent(content)) {
    throw new PatchToolError("invalid_input", `Patch would produce binary content: ${label}`);
  }
  return content;
}

interface PlanDependencies {
  context: ToolContext;
  host: FileToolHost;
  operations: FileOperations;
  cwd: string;
}

async function planChange(item: ResolvedPatchFile, deps: PlanDependencies): Promise<PatchChange> {
  const { context, operations, cwd, host } = deps;
  const { executionPath } = item;

  if (managedPersistencePathKind(executionPath, cwd)) {
    throw new PatchToolError("policy", `Patch targets a managed persistence path: ${executionPath}`);
  }
  if (isSystemPath(item.relativePath) || isSystemPath(executionPath)) {
    throw new PatchToolError("policy", `Patch targets a system path: ${executionPath}`);
  }
  const operationsToCheck: Array<"read" | "write"> =
    item.operation === "create" ? ["write"] : ["read", "write"];
  for (const operation of operationsToCheck) {
    const sandboxError = await sandboxPathError(executionPath, cwd, operation, host.settings, context.environment, context.approvedWorkspacePaths);
    if (sandboxError) throw new PatchToolError("policy", sandboxError);
  }

  if (item.operation === "create") {
    if (await statExists(operations, executionPath)) {
      throw new PatchToolError("precondition", `Cannot create a file that already exists: ${item.relativePath}`);
    }
    return {
      operation: "create",
      relativePath: item.relativePath,
      executionPath,
      newContent: validateNewContent(applyOne("", item.file, item.relativePath), item.relativePath),
    };
  }

  const beforeBytes = await readExisting(operations, executionPath, item.relativePath);
  const decoded = decodeOrThrow(beforeBytes, item.relativePath);
  const hasBom = decoded.startsWith("\uFEFF");
  const body = hasBom ? decoded.slice(1) : decoded;
  const ending = detectLineEnding(body);
  const applied = applyOne(normalizeLineEndings(body), item.file, item.relativePath);
  if (item.operation === "delete" && applied !== "") {
    throw new PatchToolError("invalid_input", `Delete patch did not empty the file: ${item.relativePath}`);
  }
  const converted = convertToLineEnding(applied, ending);
  return {
    operation: item.operation,
    relativePath: item.relativePath,
    executionPath,
    beforeHash: sha256(beforeBytes),
    newContent: validateNewContent(hasBom ? "\uFEFF" + converted : converted, item.relativePath),
  };
}

/** Parse every target without observing file contents; all target locks precede planning. */
function parsePatchFiles(patch: string, context: ToolContext): ClassifiedFile[] {
  if (typeof patch !== "string") {
    throw new PatchToolError("invalid_input", "patch must be a string.");
  }
  if (Buffer.from(patch, "utf8").toString("utf8") !== patch) {
    throw new PatchToolError("invalid_input", "Patch contains text that cannot be encoded as UTF-8 without replacement.");
  }
  for (const { pattern, label } of UNSUPPORTED_MARKERS) {
    if (pattern.test(patch)) {
      throw new PatchToolError("invalid_input", `Unsupported patch marker: ${label}.`);
    }
  }

  let parsed: ParsedDiff[];
  try {
    parsed = parsePatch(normalizeLineEndings(patch));
  } catch (error) {
    throw new PatchToolError("invalid_input", `Cannot parse patch: ${error}`);
  }
  if (parsed.length === 0) {
    throw new PatchToolError("invalid_input", "Patch contains no file sections.");
  }

  const style = pathStyle(context);
  let classified: ClassifiedFile[];
  try {
    classified = parsed.map((file) => classifyFile(file, style));
  } catch (error) {
    if (error instanceof PatchToolError) throw error;
    throw new PatchToolError("invalid_input", `Invalid patch path: ${error}`);
  }

  return classified;
}

async function resolvePatchFiles(files: ClassifiedFile[], context: ToolContext): Promise<ResolvedPatchFile[]> {
  const resolved = await Promise.all(files.map(async item => {
    const operation: EnvironmentPathOperation = item.operation === "create" ? "write" : "read";
    return { ...item, executionPath: await resolveToolPathInContext(item.relativePath, context, operation) };
  }));
  const seen = new Set<string>();
  for (const item of resolved) {
    const identity = patchPathIdentity(item.executionPath, pathStyle(context));
    if (seen.has(identity)) {
      throw new PatchToolError("invalid_input", `Patch targets the same path more than once: ${item.relativePath}`);
    }
    seen.add(identity);
  }
  return resolved;
}

async function externalPatchTargets(files: ResolvedPatchFile[], context: ToolContext): Promise<string[]> {
  const targets = await outsideResolvedWorkspacePaths(files.map(file => file.executionPath), context);
  const style = pathStyle(context);
  if (new Set(targets.map(path => patchPathIdentity(path, style))).size !== targets.length) {
    throw new PatchToolError("invalid_input", "Patch targets the same external file more than once.");
  }
  return targets;
}

async function planResolvedPatch(files: ResolvedPatchFile[], deps: PlanDependencies): Promise<PatchPlan> {
  const { context } = deps;
  if (context.approvedWorkspacePaths || files.some(file => /^(?:\/|[a-z]:)|(?:^|\/)\.\.(?:\/|$)/i.test(file.relativePath))) {
    const targets = await externalPatchTargets(files, context);
    if (targets.some(path => !context.approvedWorkspacePaths?.includes(path))) {
      throw new PatchToolError("policy", "Patch target outside the workspace was not authorized.");
    }
  }
  const changes: PatchChange[] = [];
  for (const item of files) {
    changes.push(await planChange(item, deps));
  }
  return { changes };
}

/** Read-only preview. Mutation callers must hold the complete target set through execution. */
export async function planPatch(patch: string, context: ToolContext, host: FileToolHost = {}): Promise<PatchPlan> {
  const files = await resolvePatchFiles(parsePatchFiles(patch, context), context);
  return planResolvedPatch(files, { context, host, operations: fileOperationsFor(context), cwd: context.cwd ?? process.cwd() });
}

const MAX_SUMMARY_LENGTH = 1000;

interface OperationCounts {
  create: number;
  update: number;
  delete: number;
}

function countOperations(changes: PatchChange[]): OperationCounts {
  return {
    create: changes.filter((change) => change.operation === "create").length,
    update: changes.filter((change) => change.operation === "update").length,
    delete: changes.filter((change) => change.operation === "delete").length,
  };
}

function stableSort(changes: PatchChange[]): PatchChange[] {
  return [...changes].sort((left, right) =>
    left.relativePath < right.relativePath ? -1 : left.relativePath > right.relativePath ? 1 : 0,
  );
}

/**
 * 稳定排序后的有限路径摘要。加入每条路径前先检查长度，超出时保留计数并以 `... +N more` 结束。
 * 只写路径和操作，绝不包含文件正文。
 */
function buildSummary(prefix: string, changes: PatchChange[]): string {
  const entries = changes.map((change) => `${change.relativePath}(${change.operation})`);
  const parts: string[] = [];
  for (let index = 0; index < entries.length; index += 1) {
    const remaining = entries.length - index - 1;
    const reserve = remaining > 0 ? `, ... +${remaining} more`.length : 0;
    const candidate = parts.length === 0 ? entries[index]! : `${parts.join(", ")}, ${entries[index]!}`;
    if (prefix.length + 2 + candidate.length + reserve > MAX_SUMMARY_LENGTH) break;
    parts.push(entries[index]!);
  }
  const omitted = entries.length - parts.length;
  const suffix = omitted > 0 ? `${parts.length > 0 ? ", " : ""}... +${omitted} more` : "";
  const body = parts.join(", ") + suffix;
  return body ? `${prefix}: ${body}` : prefix;
}

function patchSuccess(changes: PatchChange[], context?: ToolContext): ToolResult {
  const counts = countOperations(changes);
  const header =
    `ApplyPatch ${changes.length} files: ${counts.create} created, ${counts.update} updated, ${counts.delete} deleted`;
  return {
    content: [{
      type: "text",
      text: `Applied patch to ${changes.length} files: ${counts.create} created, ${counts.update} updated, ${counts.delete} deleted.`,
    }],
    executionState: "completed",
    compactSummary: buildSummary(header, changes),
    metadata: { changedFiles: completedFileIdentities(changes), ...(context ? { hostFileFacts: hostFileFacts(context, changes.map(change => ({
      path: change.executionPath, operation: "patch" as const,
      beforeDigest: change.operation === "create" ? "missing" : `sha256:${change.beforeHash}`,
      afterDigest: change.operation === "delete" ? "missing" : fileDigest(new TextEncoder().encode(change.newContent)),
    }))) } : {}) },
  };
}

/** Execution facts for summary consumers; bounded identities, never patch bodies. */
function completedFileIdentities(changes: PatchChange[]) {
  const files: Array<{ path: string; operation: PatchChange["operation"] }> = [];
  let bytes = 0;
  for (const change of changes) {
    const file = { path: change.relativePath, operation: change.operation };
    const size = Buffer.byteLength(JSON.stringify(file));
    // Keep the result metadata below 2 KB and 32 complete paths; never shorten an identity.
    if (files.length >= 32 || file.path.length > 256 || bytes + size > 2048) continue;
    files.push(file);
    bytes += size;
  }
  return { files, fileCount: changes.length, truncated: files.length < changes.length };
}

function patchPartialFailure(
  completed: PatchChange[],
  pending: PatchChange[],
  error: unknown,
): ToolResult {
  const describe = (list: PatchChange[]): string =>
    list.length > 0 ? list.map((change) => change.relativePath).join(", ") : "none";
  const header = `ApplyPatch incomplete: ${completed.length} completed, ${pending.length} pending`;
  return {
    content: [{
      type: "text",
      text:
        `ApplyPatch stopped after ${completed.length} of ${completed.length + pending.length} files: ${error}. ` +
        `Completed: ${describe(completed)}. Pending: ${describe(pending)}. ` +
        "Files may be partially applied; inspect the workspace.",
    }],
    isError: true,
    failureKind: "unknown_outcome",
    executionState: "unknown",
    recoveryHint: "写入可能已部分生效；逐一检查已完成与未完成文件的实际状态，不要假设已回滚。",
    compactSummary: buildSummary(header, [...completed, ...pending]),
  };
}

/** 计划／检查错误未写入；进入执行阶段的意外异常不能推断回滚。 */
export function patchErrorResult(error: unknown, executionState: "not_started" | "unknown" = "unknown"): ToolResult {
  if (error instanceof PatchToolError) {
    return {
      content: [{ type: "text", text: `Error applying patch: ${error.message}` }],
      isError: true,
      failureKind: error.kind,
      executionState: "not_started",
      ...(error.recoveryHint ? { recoveryHint: error.recoveryHint } : {}),
    };
  }
  return {
    content: [{ type: "text", text: `Error applying patch: ${error}` }],
    isError: true,
    failureKind: executionState === "not_started" ? "command" : "unknown_outcome",
    executionState,
    recoveryHint: executionState === "not_started" ? "本次未开始修改；检查路径、权限和目标当前状态。" : "补丁可能已部分生效；先检查工作区实际状态。",
  };
}

/**
 * 执行已预演的 patch：写盘前 best-effort 复核 update/delete 原始字节 hash，
 * 然后按稳定路径顺序落盘。首版只承诺“预演全有或全无”，不承诺跨文件磁盘回滚。
 */
export async function executePatchPlan(plan: PatchPlan, operations: FileOperations, context?: ToolContext): Promise<ToolResult> {
  for (const change of plan.changes) {
    if (change.beforeHash === undefined) continue;
    let current: Uint8Array;
    try {
      const item = await operations.stat(change.executionPath);
      if (!item.isFile || item.isSymbolicLink) {
        throw new PatchToolError("precondition", `Patch target is no longer a regular file: ${change.relativePath}`);
      }
      current = await operations.readBytes(change.executionPath);
    } catch (error) {
      if (isFileNotFoundError(error)) {
        throw new PatchToolError(
          "precondition",
          `Patch target changed or disappeared before writing: ${change.relativePath}`,
        );
      }
      if (error instanceof PatchToolError) throw error;
      throw new PatchToolError("command", `Patch preflight failed before writing: ${error}`);
    }
    if (sha256(current) !== change.beforeHash) {
      throw new PatchToolError("precondition", `Patch target changed after planning: ${change.relativePath}`);
    }
  }

  const ordered = stableSort(plan.changes);
  const completed: PatchChange[] = [];
  for (let index = 0; index < ordered.length; index += 1) {
    const change = ordered[index]!;
    try {
      if (change.operation === "create") {
        await operations.createTextExclusive(change.executionPath, change.newContent);
      } else if (change.operation === "update") {
        await operations.writeTextAtomic(change.executionPath, change.newContent);
      } else {
        await operations.removeFile(change.executionPath);
      }
      completed.push(change);
    } catch (error) {
      return patchPartialFailure(completed, ordered.slice(index), error);
    }
  }
  return patchSuccess(ordered, context);
}

export function createApplyPatchTool(host: FileToolHost = {}): ToolDefinition {
  return {
    name: "ApplyPatch",
    async outsideWorkspacePaths(input, context) {
      const files = await resolvePatchFiles(parsePatchFiles(input.patch as string, context), context);
      return externalPatchTargets(files, context);
    },
    serialGroup: "file_mutation",
    description:
      "Apply a standard unified diff for multi-file or multi-hunk text changes. Paths may be absolute or relative to the working directory. Supports create, update, and delete; rejects rename, binary, fuzzy, and mode patches.",
    inputSchema: {
      type: "object",
      properties: { patch: { type: "string", description: "Standard unified diff." } },
      required: ["patch"],
    },
    async execute(input, context) {
      let planning = true;
      try {
        const files = await resolvePatchFiles(parsePatchFiles(input.patch as string, context), context);
        const operations = fileOperationsFor(context);
        return await withFileMutationLock(operations, files.map(file => file.executionPath), context, async () => {
          const plan = await planResolvedPatch(files, { context, host, operations, cwd: context.cwd ?? process.cwd() });
          const instructions = await targetProjectInstructions(files.map(file => file.executionPath), context, host, true);
          if (instructions) return instructions;
          context.abortSignal?.throwIfAborted();
          planning = false;
          return executePatchPlan(plan, operations, context);
        });
      } catch (error) {
        return patchErrorResult(error, planning ? "not_started" : "unknown");
      }
    },
  };
}

export const applyPatchTool: ToolDefinition = createApplyPatchTool();
