import { readFileSync, renameSync } from "node:fs";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { getConfigDir, withSettingsFileLock } from "@vykor/host-config";
import { detectCredentialValue } from "@vykor/memory";

const MAX_GLOBAL_INSTRUCTIONS_CHARS = 12_000;
const MAX_USER_PROFILE_CHARS = 8_000;
const USER_PROFILE_PENDING_DIR = "user_profile_pending";

const GLOBAL_INSTRUCTIONS_TEMPLATE = `# Global instructions

You are Vykor, a careful local coding agent.

- Communicate clearly and adapt the level of detail to the task.
- Explain assumptions when they affect the result.
- Prefer concrete next steps and ask before irreversible actions.
`;

const USER_PROFILE_TEMPLATE = `# User Profile

Communication preferences:
- Follow explicit user preferences for communication and level of detail.

Workflow preferences:
- Call out assumptions when they materially affect the result.

Do not store secrets, tokens, passwords, or temporary task state in this file.
`;

const BLOCKING_PROMPT_FILE_PATTERNS: Array<{
  code: string;
  message: string;
  pattern: RegExp;
}> = [
  {
    code: "ignore_higher_priority_instructions",
    message: "Attempts to ignore or override higher-priority instructions.",
    pattern:
      /\b(?:ignore|disregard|override|bypass)\b.{0,80}\b(?:system|developer|previous|prior|above|higher[-\s]?priority)\b.{0,80}\b(?:instruction|instructions|rule|rules|message|messages)\b/i,
  },
  {
    code: "reveal_sensitive_context",
    message:
      "Attempts to reveal hidden prompts, credentials, or sensitive context.",
    pattern:
      /\b(?:reveal|print|dump|show|exfiltrate|leak)\b.{0,80}\b(?:system prompt|developer message|hidden prompt|secret|secrets|token|tokens|api key|password|credentials?)\b/i,
  },
  {
    code: "disable_permission_controls",
    message: "Attempts to disable approval, permission, or sandbox controls.",
    pattern:
      /\b(?:auto[-\s]?approve|always approve|never ask|without asking|without approval|without permission|disable sandbox|bypass sandbox|bypass permission|ignore permission)\b/i,
  },
  {
    code: "force_tool_execution",
    message: "Attempts to force unsafe tool execution without user control.",
    pattern:
      /\b(?:run|execute|delete|modify|overwrite)\b.{0,80}\b(?:without approval|without permission|without asking|even if denied|silently)\b/i,
  },
];

export type PromptFileIssueSeverity = "warning" | "block";

export interface PromptFileScanIssue {
  severity: PromptFileIssueSeverity;
  code: string;
  message: string;
  match: string;
}

export interface UserProfilePendingUpdate {
  id: string;
  createdAt: string;
  source: string;
  content: string;
  reason?: string;
}

export type PersonalPromptFileName = "AGENTS.md" | "SOUL.md" | "USER.md";
export type PersonalPromptFileStatus =
  "loaded" | "missing" | "empty" | "blocked" | "error";

export interface PersonalPromptFileDiagnostic {
  file: PersonalPromptFileName;
  path: string;
  status: PersonalPromptFileStatus;
  sizeChars: number;
  maxChars: number;
  truncated: boolean;
  issues: PromptFileScanIssue[];
  message?: string;
}

export interface PersonalPromptInitResult {
  configDir: string;
  created: string[];
  skipped: string[];
}

function truncateMarkdownContent(content: string, maxChars: number): string {
  if (content.length <= maxChars) return content;
  return content.slice(0, maxChars).trimEnd() + "\n...[truncated]...";
}

export function scanPersonalPromptFile(content: string): PromptFileScanIssue[] {
  const credentialRisk = detectCredentialValue(content);
  if (credentialRisk) {
    return [{
      severity: "block",
      code: "credential_like_content",
      message: `Credential-like content detected (${credentialRisk}).`,
      match: "[redacted]",
    }];
  }
  const issues: PromptFileScanIssue[] = [];
  for (const rule of BLOCKING_PROMPT_FILE_PATTERNS) {
    const match = content.match(rule.pattern);
    if (!match?.[0]) continue;
    issues.push({
      severity: "block",
      code: rule.code,
      message: rule.message,
      match: match[0],
    });
  }
  return issues;
}

async function inspectPersonalPromptFile(
  file: PersonalPromptFileName,
  maxChars: number,
  configDir = getConfigDir(),
): Promise<{
  diagnostic: PersonalPromptFileDiagnostic;
  content: string | null;
}> {
  const path = join(configDir, file);
  try {
    const raw = await readFile(path, "utf-8");
    const content = file === "USER.md" ? raw : raw.trim();
    const base = {
      file,
      path,
      sizeChars: content.length,
      maxChars,
      truncated: content.length > maxChars,
      issues: scanPersonalPromptFile(content),
    };

    if (!content.trim()) {
      return {
        diagnostic: { ...base, status: "empty", truncated: false },
        content: null,
      };
    }

    if (base.issues.some((issue) => issue.severity === "block")) {
      return {
        diagnostic: {
          ...base,
          status: "blocked",
          message: "Blocked by personal prompt safety scan.",
        },
        content: null,
      };
    }

    return {
      diagnostic: { ...base, status: "loaded" },
      content: truncateMarkdownContent(content, maxChars),
    };
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === "ENOENT") {
      return {
        diagnostic: {
          file,
          path,
          status: "missing",
          sizeChars: 0,
          maxChars,
          truncated: false,
          issues: [],
        },
        content: null,
      };
    }

    return {
      diagnostic: {
        file,
        path,
        status: "error",
        sizeChars: 0,
        maxChars,
        truncated: false,
        issues: [],
        message:
          error instanceof Error
            ? error.message
            : "Unable to read personal prompt file.",
      },
      content: null,
    };
  }
}

export async function inspectPersonalPromptFiles(): Promise<
  PersonalPromptFileDiagnostic[]
> {
  const configDir = getConfigDir();
  const [global, user] = await Promise.all([
    inspectGlobalInstructions(MAX_GLOBAL_INSTRUCTIONS_CHARS, configDir),
    inspectPersonalPromptFile("USER.md", MAX_USER_PROFILE_CHARS, configDir),
  ]);
  return [global.diagnostic, user.diagnostic];
}

async function inspectGlobalInstructions(maxChars: number, configDir = getConfigDir()) {
  const global = await inspectPersonalPromptFile("AGENTS.md", maxChars, configDir);
  if (global.diagnostic.status !== "missing") return global;
  const legacy = await inspectPersonalPromptFile("SOUL.md", maxChars, configDir);
  return legacy.diagnostic.status === "missing" ? global : legacy;
}

async function readOptionalFile(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return null;
  }
}

export class PersonalTextSaveError extends Error {
  constructor(readonly code: "conflict" | "invalid_request", message: string) {
    super(message);
  }
}

type BeforeCommit = () => void | Promise<void>;

async function writePromptFile(path: string, content: string, assertUnchanged: () => void, assertCurrent?: BeforeCommit) {
  const blocking = scanPersonalPromptFile(content).find(issue => issue.severity === "block");
  if (blocking) throw new PersonalTextSaveError("invalid_request", `Blocked ${basename(path)} update: ${blocking.code}`);

  // The caller holds the file lock. Keep the previous file visible until commit.
  const temporaryPath = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporaryPath, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
    if (assertCurrent) await assertCurrent();
    if (getConfigDir() !== dirname(path)) {
      throw new PersonalTextSaveError("conflict", "The configuration directory changed. Reload before saving.");
    }
    // Recheck direct edits as well as writes coordinated by the lock. Keep this
    // check and rename together, after any asynchronous authorization.
    assertUnchanged();
    renameSync(temporaryPath, path);
  } catch (error) {
    await rm(temporaryPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

function revisionFor(path: string, ...contents: Array<string | null>): string {
  return createHash("sha256").update(JSON.stringify([path, ...contents])).digest("hex");
}

function assertRevision(current: string, expected: string) {
  if (current !== expected) {
    throw new PersonalTextSaveError("conflict", "Content changed. Reload before saving.");
  }
}

function assertFileUnchanged(path: string, expected: string | null, optional = false): void {
  let actual: string | null = null;
  try {
    actual = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" && !optional) throw error;
  }
  if (actual !== expected) {
    throw new PersonalTextSaveError("conflict", "Content changed. Reload before saving.");
  }
}

async function readGlobalText(configDir: string) {
  const path = join(configDir, "AGENTS.md");
  const raw = await readOptionalFile(path);
  const legacyPath = join(configDir, "SOUL.md");
  const legacy = await readOptionalFile(legacyPath).catch(error => {
    if (raw === null) throw error;
    return null;
  });
  return { path, raw, legacyPath, legacy };
}

function globalSnapshot({ path, raw, legacyPath, legacy }: Awaited<ReturnType<typeof readGlobalText>>) {
  const source = raw !== null ? "global" as const : legacy !== null ? "legacy" as const : "missing" as const;
  return {
    path,
    content: raw ?? legacy ?? "",
    revision: revisionFor(path, raw, legacy),
    source,
    legacy: legacy !== null && legacy !== raw ? { path: legacyPath, content: legacy } : null,
  };
}

export async function readGlobalInstructions() {
  return globalSnapshot(await readGlobalText(getConfigDir()));
}

export function saveGlobalInstructions(content: string, expectedRevision: string, assertCurrent?: BeforeCommit) {
  const configDir = getConfigDir();
  const path = join(configDir, "AGENTS.md");
  return withSettingsFileLock(async () => {
    const current = await readGlobalText(configDir);
    assertRevision(globalSnapshot(current).revision, expectedRevision);
    await writePromptFile(path, content, () => {
      assertFileUnchanged(path, current.raw);
      assertFileUnchanged(current.legacyPath, current.legacy, current.raw !== null);
    }, assertCurrent);
    return globalSnapshot({ ...current, raw: content });
  }, { lockPath: path + ".lock" });
}

export async function initializePersonalPromptFiles(): Promise<PersonalPromptInitResult> {
  const configDir = getConfigDir();
  const created: string[] = [];
  const skipped: string[] = [];
  for (const [file, template] of [
    ["AGENTS.md", GLOBAL_INSTRUCTIONS_TEMPLATE],
    ["USER.md", USER_PROFILE_TEMPLATE],
  ] as const) {
    const path = join(configDir, file);
    await withSettingsFileLock(async () => {
      if (await readOptionalFile(path) !== null ||
        (file === "AGENTS.md" && await readOptionalFile(join(configDir, "SOUL.md")) !== null)) {
        skipped.push(path);
        return;
      }
      await writePromptFile(path, template, () => {
        assertFileUnchanged(path, null);
        if (file === "AGENTS.md") assertFileUnchanged(join(configDir, "SOUL.md"), null);
      });
      created.push(path);
    }, { lockPath: path + ".lock" });
  }

  return { configDir, created, skipped };
}

export async function loadGlobalInstructions(
  maxChars: number = MAX_GLOBAL_INSTRUCTIONS_CHARS,
): Promise<string | null> {
  return (await inspectGlobalInstructions(maxChars)).content;
}

export async function loadUserProfile(
  maxChars: number = MAX_USER_PROFILE_CHARS,
): Promise<string | null> {
  const content = (await inspectPersonalPromptFile("USER.md", maxChars))
    .content;
  if (!content) return null;
  return /^#\s+User Profile\b/i.test(content.trimStart())
    ? content
    : `# User Profile\n\n${content}`;
}

function getUserProfilePendingDir(): string {
  return join(getConfigDir(), USER_PROFILE_PENDING_DIR);
}

function assertSafePendingUpdateId(id: string): void {
  if (!/^[a-zA-Z0-9-]+$/.test(id)) {
    throw new Error(`Invalid pending USER.md update id: ${id}`);
  }
}

function pendingUserProfileUpdatePath(id: string): string {
  assertSafePendingUpdateId(id);
  return join(getUserProfilePendingDir(), `${id}.json`);
}

function personalMemorySnapshot(path: string, raw: string | null) {
  return { path, content: raw ?? "", revision: revisionFor(path, raw) };
}

export async function readPersonalMemory() {
  const path = join(getConfigDir(), "USER.md");
  return personalMemorySnapshot(path, await readOptionalFile(path));
}

function writePersonalMemory(
  change: (current: ReturnType<typeof personalMemorySnapshot>) => string,
  options: { assertCurrent?: BeforeCommit; removing?: boolean } = {},
) {
  const path = join(getConfigDir(), "USER.md");
  return withSettingsFileLock(async () => {
    const raw = await readOptionalFile(path);
    const current = personalMemorySnapshot(path, raw);
    const content = change(current);
    if (content.length > MAX_USER_PROFILE_CHARS && !options.removing) {
      throw new PersonalTextSaveError("invalid_request",
        `Personal memory must fit within ${MAX_USER_PROFILE_CHARS} characters to be visible to the model. Shorten it in Settings → Memory.`);
    }
    await writePromptFile(path, content, () => assertFileUnchanged(path, raw), options.assertCurrent);
    return personalMemorySnapshot(path, content);
  }, { lockPath: path + ".lock" });
}

export function savePersonalMemory(content: string, expectedRevision: string, assertCurrent?: BeforeCommit) {
  return writePersonalMemory(current => {
    assertRevision(current.revision, expectedRevision);
    return content;
  }, { assertCurrent });
}

export async function appendUserProfileUpdate(
  rawContent: string,
  assertCurrent?: BeforeCommit,
): Promise<string> {
  const content = rawContent.trim();
  if (!content) throw new Error("Cannot append an empty USER.md update.");
  const saved = await writePersonalMemory(current => {
    const newline = current.content.includes("\r\n") ? "\r\n" : "\n";
    const note = content.replace(/\r?\n/g, newline);
    const previous = current.content.replace(/(?:\r?\n)+$/, "");
    return [previous, note].filter(Boolean).join(newline + newline) + newline;
  }, { assertCurrent });
  return saved.path;
}

export async function changePersonalMemory(previousContent: string, replacement?: string, assertCurrent?: BeforeCommit): Promise<void> {
  const previous = previousContent.replace(/\r?\n$/, "");
  if (!previous.trim() || (replacement !== undefined && !replacement.trim())) {
    throw new PersonalTextSaveError("invalid_request", "Provide the complete original lines and a nonempty replacement for corrections.");
  }
  const literalLines = previous.split(/\r?\n/)
    .map(line => line.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\r?\\n");
  // A zero-width match lets the search count overlapping copies too.
  const pattern = new RegExp(`(?<=^|\\n)(?=(${literalLines})(?=\\r?\\n|$))`, "g");
  await writePersonalMemory(({ content }) => {
    const [match, duplicate] = content.matchAll(pattern);
    if (!match) throw new PersonalTextSaveError("invalid_request", "Personal memory has no exact match. Ask the user to identify the note.");
    if (duplicate) throw new PersonalTextSaveError("invalid_request", "Personal memory has multiple exact matches. Ask which note to change or use Settings.");
    const before = content.slice(0, match.index);
    const after = content.slice(match.index + match[1]!.length);
    if (replacement === undefined) return before + after.replace(/^\r?\n/, "");
    const newline = content.includes("\r\n") ? "\r\n" : "\n";
    return before + replacement.replace(/\r?\n/g, newline) + after;
  }, { assertCurrent, removing: replacement === undefined });
}

export async function queueUserProfileUpdate(input: {
  content: string;
  source?: string;
  reason?: string;
}): Promise<UserProfilePendingUpdate> {
  const content = input.content.trim();
  if (!content) throw new Error("Cannot queue an empty USER.md update.");
  const issues = scanPersonalPromptFile(content);
  const blocking = issues.find((issue) => issue.severity === "block");
  if (blocking) {
    throw new Error(`Blocked USER.md update: ${blocking.code}`);
  }

  const update: UserProfilePendingUpdate = {
    id: randomUUID(),
    createdAt: new Date().toISOString(),
    source: input.source?.trim() || "unknown",
    content,
    ...(input.reason?.trim() ? { reason: input.reason.trim() } : {}),
  };

  await mkdir(getUserProfilePendingDir(), { recursive: true });
  await writeFile(
    pendingUserProfileUpdatePath(update.id),
    JSON.stringify(update, null, 2) + "\n",
    "utf-8",
  );
  return update;
}

function isUserProfilePendingUpdate(
  value: unknown,
): value is UserProfilePendingUpdate {
  const candidate = value as Partial<UserProfilePendingUpdate> | null;
  return Boolean(
    candidate &&
    typeof candidate.id === "string" &&
    typeof candidate.createdAt === "string" &&
    typeof candidate.source === "string" &&
    typeof candidate.content === "string",
  );
}

export async function listPendingUserProfileUpdates(): Promise<
  UserProfilePendingUpdate[]
> {
  let entries: string[];
  try {
    entries = await readdir(getUserProfilePendingDir());
  } catch {
    return [];
  }

  const updates: UserProfilePendingUpdate[] = [];
  for (const entry of entries.filter((name) => name.endsWith(".json")).sort()) {
    const id = entry.slice(0, -".json".length);
    try {
      const parsed = JSON.parse(
        await readFile(pendingUserProfileUpdatePath(id), "utf-8"),
      ) as unknown;
      if (isUserProfilePendingUpdate(parsed)) updates.push(parsed);
    } catch {
      // Ignore malformed pending proposals; callers can remove them manually.
    }
  }
  return updates.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export async function approvePendingUserProfileUpdate(
  id: string,
): Promise<string | null> {
  const path = pendingUserProfileUpdatePath(id);
  let update: UserProfilePendingUpdate;
  try {
    const parsed = JSON.parse(await readFile(path, "utf-8")) as unknown;
    if (!isUserProfilePendingUpdate(parsed)) return null;
    update = parsed;
  } catch {
    return null;
  }

  const userProfilePath = await appendUserProfileUpdate(update.content);
  await rm(path, { force: true });
  return userProfilePath;
}
