import { accessSync, constants, existsSync, statSync } from "node:fs"
import { isAbsolute, join } from "node:path"

export type DetectedTerminalShell = { id: string; label: string; command: string }

export type DetectShellOps = {
  platform: string
  env: NodeJS.ProcessEnv | Record<string, string | undefined>
  fileExists: (path: string) => boolean
  joinPath: (...parts: string[]) => string
}

export function listDetectedTerminalShells(ops?: DetectShellOps): DetectedTerminalShell[] {
  const resolved = ops ?? {
    platform: process.platform,
    env: process.env,
    fileExists: existsSync,
    joinPath: join,
  }

  if (resolved.platform === "win32") return detectWindowsShells(resolved)
  if (resolved.platform === "darwin") return detectPosixShells(["zsh", "bash"], resolved)
  return detectPosixShells(["bash", "sh"], resolved)
}

export function toPublicTerminalShells(
  shells: DetectedTerminalShell[]
): Array<{ id: string; label: string }> {
  return shells.map(({ id, label }) => ({ id, label }))
}

export function resolvePreferredTerminalShell(
  id: string | null | undefined,
  shells = listDetectedTerminalShells()
): string | undefined {
  return shells.find((item) => item.id === id?.trim())?.command
}

export function terminalShellFileError(executable: string): string | null {
  try {
    if (!isAbsolute(executable) || !statSync(executable).isFile())
      return "请选择存在的 Shell 可执行文件绝对路径。"
    accessSync(executable, process.platform === "win32" ? constants.F_OK : constants.X_OK)
    return null
  } catch {
    return `Shell 文件不可用：${executable}。请重新选择。`
  }
}

function detectWindowsShells(ops: DetectShellOps): DetectedTerminalShell[] {
  const shells: DetectedTerminalShell[] = []
  const pwsh = findOnPath("pwsh.exe", ops)
  if (pwsh) shells.push({ id: "pwsh", label: "PowerShell 7", command: pwsh })

  const systemRoot = ops.env.SystemRoot ?? "C:\\Windows"
  const powershell =
    firstExisting(
      [
        ops.joinPath(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
        findOnPath("powershell.exe", ops),
      ],
      ops.fileExists
    ) ?? undefined
  if (powershell) shells.push({ id: "powershell", label: "Windows PowerShell", command: powershell })

  const cmd =
    firstExisting([ops.env.ComSpec, ops.env.COMSPEC, findOnPath("cmd.exe", ops)], ops.fileExists) ??
    undefined
  if (cmd) shells.push({ id: "cmd", label: "命令提示符", command: cmd })

  const gitBash = firstExisting(gitBashCandidates(ops), ops.fileExists)
  if (gitBash) shells.push({ id: "git-bash", label: "Git Bash", command: gitBash })

  return shells
}

function detectPosixShells(
  names: Array<"zsh" | "bash" | "sh">,
  ops: DetectShellOps
): DetectedTerminalShell[] {
  const shells: DetectedTerminalShell[] = []
  for (const name of names) {
    const path = `/bin/${name}`
    if (ops.fileExists(path)) shells.push({ id: name, label: name, command: path })
  }
  return shells
}

function gitBashCandidates(ops: DetectShellOps): string[] {
  const roots = ["C:\\Program Files", "C:\\Program Files (x86)", "D:\\Program Files", "D:\\Program Files (x86)"]
  return [
    ...roots.map((root) => ops.joinPath(root, "Git", "bin", "bash.exe")),
    ...roots.map((root) => ops.joinPath(root, "Git", "usr", "bin", "bash.exe")),
  ]
}

function findOnPath(executable: string, ops: DetectShellOps): string | undefined {
  const path = ops.env.Path ?? ops.env.PATH ?? ""
  const delimiter = ops.platform === "win32" ? ";" : ":"
  for (const rawDirectory of path.split(delimiter)) {
    const directory = rawDirectory.trim().replace(/^"|"$/g, "")
    if (!directory) continue
    const candidate = ops.joinPath(directory, executable)
    if (ops.fileExists(candidate)) return candidate
  }
  return undefined
}

function firstExisting(
  candidates: Array<string | undefined>,
  fileExists: (path: string) => boolean
): string | undefined {
  return candidates.find((candidate): candidate is string => Boolean(candidate && fileExists(candidate)))
}
