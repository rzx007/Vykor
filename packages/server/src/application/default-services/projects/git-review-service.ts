import { execFile } from "node:child_process"
import { lstat, readFile, realpath, stat } from "node:fs/promises"
import { isAbsolute, relative, resolve, sep } from "node:path"
import { promisify } from "node:util"

import type {
  GitReviewChangedFile,
  GitReviewChangesOptions,
  GitReviewChangesResult,
  GitReviewDiffScope,
  GitReviewFileDiffOptions,
  GitReviewFileDiffResult,
  GitReviewFileStatus,
  GitReviewRepositoryResult,
} from "@vykor/domain-contracts/workspace-changes";

export type GitReviewRunner = (cwd: string, args: string[], maxBuffer?: number) => Promise<string>;

const execAsync = promisify(execFile)
const maxPatchBuffer = 8 * 1024 * 1024
const maxUntrackedStatBytes = 1_250_000
const textDecoder = new TextDecoder("utf-8", { fatal: false })
const textEncoder = new TextEncoder()
// 默认 core.quotepath=true 会把非 ASCII 路径转义成 "Rome-App-\347\232\204..." 这种形式，
// 直接当路径用会导致 stat/diff 找不到文件。关闭转义让 git 原样输出 UTF-8 路径。
const gitConfigArgs = ["-c", "core.quotepath=false"]

export class GitReviewService {
  constructor(private readonly execute: GitReviewRunner = runLocalGit) {}

  private readonly runGit: GitReviewRunner = (cwd, args, maxBuffer) => {
    return this.execute(cwd, [...gitConfigArgs, ...args], maxBuffer)
  }

  async isRepository(input: { path: string }): Promise<GitReviewRepositoryResult> {
    try {
      const path = await resolveDirectory(input.path)
      const stdout = await this.runGit(path, ["rev-parse", "--show-toplevel"])
      const rootPath = stdout.trim()
      return rootPath ? { isRepository: true, rootPath } : { isRepository: false, rootPath: null }
    } catch {
      return { isRepository: false, rootPath: null }
    }
  }

  async changes(input: GitReviewChangesOptions & { rootPath: string }): Promise<GitReviewChangesResult> {
    const rootPath = await resolveDirectory(input.rootPath)
    const scope = normalizeDiffScope(input.scope)
    const diffArgs = [
      ...diffArgsForScope(scope),
      ...(input.ignoreWhitespace === true ? ["--ignore-all-space"] : []),
    ]
    const [numstatOutput, nameStatusOutput, untrackedOutput] = await Promise.all([
      this.runGit(rootPath, ["diff", "--numstat", ...diffArgs, "--", "."]),
      this.runGit(rootPath, ["diff", "--name-status", ...diffArgs, "--", "."]),
      scope === "staged"
        ? Promise.resolve("")
        : this.runGit(rootPath, ["ls-files", "--others", "--exclude-standard"]),
    ])

    const statsByPath = parseNumstat(numstatOutput)
    const trackedFiles = parseNameStatus(nameStatusOutput).map((entry) => {
      const stats = statsByPath.get(entry.path)
      return {
        path: entry.path,
        ...(entry.oldPath ? { oldPath: entry.oldPath } : {}),
        status: entry.status,
        additions: stats?.additions ?? null,
        deletions: stats?.deletions ?? null,
        binary: stats?.binary ?? false,
      } satisfies GitReviewChangedFile
    })

    const trackedPaths = new Set(trackedFiles.map((file) => file.path))
    const untrackedFiles = await Promise.all(
      untrackedOutput
        .split(/\r?\n/)
        .map((line) => normalizeGitPath(line.trim()))
        .filter((path) => path && !trackedPaths.has(path))
        .map((path) => toUntrackedFile(rootPath, path))
    )

    const visibleTracked =
      input.ignoreWhitespace === true
        ? trackedFiles.filter((file) => statsByPath.has(file.path))
        : trackedFiles
    const files = [...visibleTracked, ...untrackedFiles].sort((left, right) =>
      left.path.localeCompare(right.path)
    )
    const totalAdditions = files.reduce((total, file) => total + (file.additions ?? 0), 0)
    const totalDeletions = files.reduce((total, file) => total + (file.deletions ?? 0), 0)

    return { rootPath, files, totalAdditions, totalDeletions }
  }

  async fileDiff(input: GitReviewFileDiffOptions & { rootPath: string }): Promise<GitReviewFileDiffResult> {
    const rootPath = await resolveDirectory(input.rootPath)
    const path = normalizeRequestedPath(rootPath, input.path)
    const scope = normalizeDiffScope(input.scope)
    try {
      if (
        scope !== "staged" &&
        (input.status === "untracked" || !(await isTrackedFile(this.runGit, rootPath, path)))
      ) {
        return await untrackedFileDiff(rootPath, path)
      }

      const patch = await this.runGit(
        rootPath,
        [
          "diff",
          ...diffArgsForScope(scope),
          ...(input.ignoreWhitespace === true ? ["--ignore-all-space"] : []),
          "--",
          path,
        ],
        maxPatchBuffer
      )
      return {
        path,
        patch: patch || "(no diff)",
        binary: isBinaryPatch(patch),
      }
    } catch (error) {
      throw new Error(`无法读取文件 diff: ${errorMessage(error)}`)
    }
  }
}

function normalizeDiffScope(value: unknown): GitReviewDiffScope {
  return value === "unstaged" || value === "staged" ? value : "uncommitted"
}

function diffArgsForScope(scope: GitReviewDiffScope): string[] {
  if (scope === "staged") return ["--cached", "HEAD"]
  if (scope === "unstaged") return []
  return ["HEAD"]
}

async function isTrackedFile(runGit: GitReviewRunner, rootPath: string, path: string): Promise<boolean> {
  try {
    await runGit(rootPath, ["ls-files", "--error-unmatch", "--", path])
    return true
  } catch {
    return false
  }
}

async function untrackedFileDiff(
  rootPath: string,
  path: string
): Promise<GitReviewFileDiffResult> {
  const file = await readUntrackedPath(rootPath, path)
  if (!file) throw new Error("文件不存在或不是项目内的普通文件。")
  const { absolutePath, info } = file

  if (info.size > maxUntrackedStatBytes) {
    return {
      path,
      patch: "(binary)",
      binary: true,
    }
  }

  const buffer = await readFile(absolutePath)
  const binary = buffer.subarray(0, Math.min(buffer.length, 8_000)).includes(0)
  if (binary) {
    return {
      path,
      patch: "(binary)",
      binary: true,
    }
  }

  return {
    path,
    patch: createNewFilePatch(path, textDecoder.decode(buffer), info.mode),
    binary: false,
  }
}

async function resolveDirectory(value: unknown): Promise<string> {
  if (typeof value !== "string" || !value.trim()) throw new Error("项目路径不能为空。")
  const path = resolve(value)
  const info = await stat(path)
  if (!info.isDirectory()) throw new Error("项目路径不是目录。")
  return path
}

function normalizeRequestedPath(rootPath: string, value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new Error("文件路径不能为空。")
  const normalized = normalizeGitPath(value.trim())
  const relativePath = relative(rootPath, resolve(rootPath, normalized))
  if (
    !relativePath ||
    relativePath === ".." ||
    relativePath.startsWith(`..${sep}`) ||
    isAbsolute(relativePath) ||
    isAbsolute(normalized)
  ) {
    throw new Error("文件必须位于当前项目目录内。")
  }
  return normalizeGitPath(relativePath)
}

async function runLocalGit(cwd: string, args: string[], maxBuffer = 1024 * 1024): Promise<string> {
  try {
    const { stdout } = await execAsync("git", args, {
      cwd,
      maxBuffer,
      windowsHide: true,
    })
    return stdout
  } catch (error) {
    throw new Error(errorMessage(error))
  }
}

function parseNumstat(
  output: string
): Map<string, Pick<GitReviewChangedFile, "additions" | "deletions" | "binary">> {
  const stats = new Map<string, Pick<GitReviewChangedFile, "additions" | "deletions" | "binary">>()

  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) continue
    const [additionsText, deletionsText, ...pathParts] = line.split("\t")
    const rawPath = pathParts.join("\t")
    const path = normalizeGitPath(parseRenamePath(rawPath))
    if (!path) continue
    const binary = additionsText === "-" || deletionsText === "-"
    stats.set(path, {
      additions: binary ? null : parseCount(additionsText),
      deletions: binary ? null : parseCount(deletionsText),
      binary,
    })
  }

  return stats
}

function parseNameStatus(
  output: string
): Array<{ path: string; oldPath?: string; status: GitReviewFileStatus }> {
  const files: Array<{ path: string; oldPath?: string; status: GitReviewFileStatus }> = []

  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) continue
    const [statusText, firstPath, secondPath] = line.split("\t")
    if (!statusText || !firstPath) continue
    const status = toFileStatus(statusText)
    const path = normalizeGitPath(secondPath ?? firstPath)
    const oldPath = secondPath ? normalizeGitPath(firstPath) : undefined
    if (!path) continue
    files.push({ path, ...(oldPath ? { oldPath } : {}), status })
  }

  return files
}

function toFileStatus(statusText: string): GitReviewFileStatus {
  const code = statusText[0]
  if (code === "A") return "added"
  if (code === "D") return "deleted"
  if (code === "R") return "renamed"
  if (code === "C") return "copied"
  return "modified"
}

function parseCount(value: string | undefined): number | null {
  if (!value) return null
  const parsed = Number.parseInt(value, 10)
  return Number.isFinite(parsed) ? parsed : null
}

function parseRenamePath(value: string): string {
  const braceExpanded = value.replace(/\{([^{}]*) => ([^{}]*)\}/g, "$2")
  const plainRenameMatch = braceExpanded.match(/^.* => (.*)$/)
  return plainRenameMatch?.[1] ?? braceExpanded
}

function normalizeGitPath(value: string): string {
  return decodeGitQuotedPath(value).replace(/\\/g, "/")
}

// git 在路径含 "、\ 或控制字符时仍会输出 "..." 形式的 C 转义（如 \347\232\204），
// 这里按字节还原再按 UTF-8 解码，避免中文等非 ASCII 文件名被当成转义字面量。
function decodeGitQuotedPath(value: string): string {
  if (value.length < 2 || !value.startsWith('"') || !value.endsWith('"')) return value
  const inner = value.slice(1, -1)
  const bytes: number[] = []
  for (let index = 0; index < inner.length; index += 1) {
    const char = inner[index]
    if (char !== "\\") {
      for (const byte of textEncoder.encode(char)) bytes.push(byte)
      continue
    }
    const octal = /^[0-7]{1,3}/.exec(inner.slice(index + 1))
    if (octal) {
      bytes.push(Number.parseInt(octal[0], 8) & 0xff)
      index += octal[0].length
      continue
    }
    const escaped = inner[index + 1]
    if (escaped === undefined) break
    const decoded = escapeBytes[escaped]
    if (decoded === undefined) bytes.push(...textEncoder.encode(escaped))
    else bytes.push(decoded)
    index += 1
  }
  return textDecoder.decode(Uint8Array.from(bytes))
}

const escapeBytes: Record<string, number> = {
  a: 7,
  b: 8,
  f: 12,
  n: 10,
  r: 13,
  t: 9,
  v: 11,
  "\\": 92,
  '"': 34,
}

function isBinaryPatch(patch: string): boolean {
  return /^Binary files /m.test(patch) || /^GIT binary patch$/m.test(patch)
}

async function toUntrackedFile(rootPath: string, path: string): Promise<GitReviewChangedFile> {
  const file = await readUntrackedPath(rootPath, path).catch(() => null)
  if (!file || file.info.size > maxUntrackedStatBytes) {
    return {
      path,
      status: "untracked",
      additions: null,
      deletions: null,
      binary: false,
    }
  }

  const buffer = await readFile(file.absolutePath)
  const binary = buffer.subarray(0, Math.min(buffer.length, 8_000)).includes(0)
  if (binary) {
    return {
      path,
      status: "untracked",
      additions: null,
      deletions: null,
      binary: true,
    }
  }

  return {
    path,
    status: "untracked",
    additions: countLines(textDecoder.decode(buffer)),
    deletions: 0,
    binary: false,
  }
}

async function readUntrackedPath(rootPath: string, path: string) {
  const absolutePath = resolve(rootPath, path)
  const info = await lstat(absolutePath)
  if (!info.isFile()) return null
  const [root, actual] = await Promise.all([realpath(rootPath), realpath(absolutePath)])
  normalizeRequestedPath(root, relative(root, actual))
  return { absolutePath: actual, info }
}

function countLines(value: string): number {
  if (!value) return 0
  return value.endsWith("\n") ? value.split(/\r?\n/).length - 1 : value.split(/\r?\n/).length
}

function createNewFilePatch(path: string, content: string, mode: number): string {
  const normalized = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n")
  const fileMode = mode & 0o111 ? "100755" : "100644"
  const body = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized
  const lines = body ? body.split("\n") : []
  const header = [
    `diff --git a/${path} b/${path}`,
    `new file mode ${fileMode}`,
    "index 0000000..0000000",
    "--- /dev/null",
    `+++ b/${path}`,
  ]

  if (lines.length === 0) return `${header.join("\n")}\n`

  const hunk = [`@@ -0,0 +1,${lines.length} @@`, ...lines.map((line) => `+${line}`)]
  if (!normalized.endsWith("\n")) hunk.push("\\ No newline at end of file")
  return `${[...header, ...hunk].join("\n")}\n`
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

export const localGitReviewService = new GitReviewService()
