import { execFile } from "node:child_process"
import { mkdir, open, readFile, realpath, rename, stat, unlink } from "node:fs/promises"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { homedir } from "node:os"
import { promisify } from "node:util"
import type { GitDetection, GitIdentity, GitIdentityEdit } from "@vykor/domain-contracts/sessions"

const exec = promisify(execFile)
export interface GitIdentityEnvironment {
  kind: "native" | "wsl"
  distribution?: string
  env?: Record<string, string>
  signal?: AbortSignal
}

export async function readGitProjectDirectory(path: string) {
  const cwd = await realpath(path)
  const root = await stat(cwd, { bigint: true })
  if (!root.isDirectory()) throw new Error("项目路径已不是目录。")
  return { cwd, identity: [root.dev.toString(), root.ino.toString(), root.birthtimeNs.toString()] }
}

export function gitConfigInProject(cwd: string, configPath: string) {
  const path = relative(cwd, configPath)
  return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path)
}

export async function gitIdentityConfigLocation(scope: "global" | "project", cwd: string | undefined, environment: GitIdentityEnvironment) {
  const path = await gitIdentityConfigFile(scope, cwd, environment)
  const target = await realpath(path).catch((error: NodeJS.ErrnoException) => {
    if (scope === "global" && error.code === "ENOENT") return path
    throw error
  })
  return [path, target] as const
}

export async function gitIdentityProjectRoot(cwd: string, environment: GitIdentityEnvironment): Promise<string> {
  const root = (await runIdentityGit(["rev-parse", "--show-toplevel"], cwd, environment)).trim();
  return realpath(await hostGitPath(root, environment));
}

export async function pinGitIdentityEnvironment(environment: GitIdentityEnvironment): Promise<GitIdentityEnvironment> {
  if (environment.kind !== "wsl" || environment.distribution || process.platform !== "win32") return environment
  try {
    const { stdout } = await exec("wsl.exe", ["--exec", "sh", "-c", 'printf "%s" "$WSL_DISTRO_NAME"'], {
      windowsHide: true, timeout: 15_000, signal: environment.signal,
    })
    return { ...environment, distribution: stdout.trim() || undefined }
  } catch {
    environment.signal?.throwIfAborted()
    return environment
  }
}
export async function runIdentityGit(
  args: string[],
  cwd: string | undefined,
  environment: GitIdentityEnvironment = { kind: "native" }
) {
  if (environment.kind === "wsl") {
    const distribution = environment.distribution
      ? ["--distribution", environment.distribution]
      : []
    const linuxCwd = cwd ? await gitPath(cwd, environment) : undefined
    return (
      await exec(
        "wsl.exe",
        [
          ...distribution,
          ...(linuxCwd ? ["--cd", linuxCwd] : []),
          "--exec",
          "env",
          ...Object.entries(environment.env ?? {}).map(([key, value]) => `${key}=${value}`),
          "git",
          ...args,
        ],
        { windowsHide: true, timeout: 15_000, maxBuffer: 8 * 1024 * 1024, signal: environment.signal }
      )
    ).stdout
  }
  return (
    await exec("git", args, {
      cwd,
      env: { ...process.env, ...environment.env },
      windowsHide: true,
      timeout: 15_000,
      maxBuffer: 8 * 1024 * 1024,
      signal: environment.signal,
    })
  ).stdout
}
async function gitPath(path: string, environment: GitIdentityEnvironment) {
  if (environment.kind !== "wsl") return path
  return (
    await exec(
      "wsl.exe",
      [
        ...(environment.distribution ? ["--distribution", environment.distribution] : []),
        "--exec",
        "wslpath",
        "-a",
        path,
      ],
      { windowsHide: true, timeout: 15_000, signal: environment.signal }
    )
  ).stdout.trim()
}
async function hostGitPath(path: string, environment: GitIdentityEnvironment) {
  if (environment.kind !== "wsl") return path
  return (
    await exec(
      "wsl.exe",
      [
        ...(environment.distribution ? ["--distribution", environment.distribution] : []),
        "--exec",
        "wslpath",
        "-w",
        path,
      ],
      { windowsHide: true, timeout: 15_000, signal: environment.signal }
    )
  ).stdout.trim()
}
export async function gitIdentityConfigFile(
  scope: "global" | "project",
  cwd: string | undefined,
  environment: GitIdentityEnvironment
) {
  if (scope === "project") {
    const common = (
      await runIdentityGit(["rev-parse", "--path-format=absolute", "--git-common-dir"], cwd, environment)
    ).trim()
    return join(await hostGitPath(common, environment), "config")
  }
  if (environment.kind === "wsl") {
    const script =
      'if [ -n "${GIT_CONFIG_GLOBAL-}" ]; then printf "%s" "$GIT_CONFIG_GLOBAL"; elif [ -f "$HOME/.gitconfig" ]; then printf "%s/.gitconfig" "$HOME"; elif [ -f "${XDG_CONFIG_HOME:-$HOME/.config}/git/config" ]; then printf "%s/git/config" "${XDG_CONFIG_HOME:-$HOME/.config}"; else printf "%s/.gitconfig" "$HOME"; fi'
    const path = (
      await exec(
        "wsl.exe",
        [
          ...(environment.distribution ? ["--distribution", environment.distribution] : []),
          "--exec",
          "env",
          ...Object.entries(environment.env ?? {}).map(([key, value]) => `${key}=${value}`),
          "sh",
          "-c",
          script,
        ],
        { windowsHide: true, timeout: 15_000, signal: environment.signal }
      )
    ).stdout.trim()
    return hostGitPath(path, environment)
  }
  const env = { ...process.env, ...environment.env }
  if (env.GIT_CONFIG_GLOBAL !== undefined) {
    if (!env.GIT_CONFIG_GLOBAL) throw new Error("全局 Git 配置已被环境变量禁用。")
    return resolve(env.GIT_CONFIG_GLOBAL)
  }
  const homeDirectory = env.HOME ?? homedir()
  const dotConfig = resolve(homeDirectory, ".gitconfig")
  const xdgConfig = resolve(env.XDG_CONFIG_HOME ?? join(homeDirectory, ".config"), "git", "config")
  const dotExists = await stat(dotConfig)
    .then(() => true)
    .catch((error) => {
      if (error.code === "ENOENT") return false
      throw error
    })
  const xdgExists = await stat(xdgConfig)
    .then(() => true)
    .catch((error) => {
      if (error.code === "ENOENT") return false
      throw error
    })
  return dotExists ? dotConfig : xdgExists ? xdgConfig : dotConfig
}
export async function writeGitIdentity(
  input: GitIdentityEdit & { scope: "global" | "project" },
  cwd: string | undefined,
  environment: GitIdentityEnvironment,
  verifyTarget?: (configuredPath: string, target: string) => Promise<void>
) {
  validateIdentity(input)
  const configuredPath = await gitIdentityConfigFile(input.scope, cwd, environment)
  environment.signal?.throwIfAborted()
  const target = await realpath(configuredPath).catch((error) => {
    if (error.code === "ENOENT") return configuredPath
    throw error
  })
  await verifyTarget?.(configuredPath, target)
  environment.signal?.throwIfAborted()
  await mkdir(dirname(configuredPath), { recursive: true })
  const locks = new Set<string>()
  try {
    // Match Git's own config lock, also preserving an existing configuration symlink.
    for (const path of [...new Set([configuredPath, target])]) {
      const lock = `${path}.lock`
      const handle = await open(lock, "wx", 0o600).catch((error) => {
        if (error.code === "EEXIST") throw new Error("Git 配置正在被其他程序修改，请稍后重试。")
        throw error
      })
      locks.add(lock)
      await handle.close()
    }
    const old = await readGitIdentity(input.scope, cwd, environment)
    if (old.configuredName !== input.expectedName || old.configuredEmail !== input.expectedEmail)
      throw new Error("提交身份已被修改，请重新读取后保存。")
    const lock = `${target}.lock`
    const original = await readFile(target).catch((error) => {
      if (error.code === "ENOENT") return Buffer.alloc(0)
      throw error
    })
    const handle = await open(lock, "w")
    try {
      await handle.writeFile(original)
      const mode = await stat(target).catch(() => null)
      if (mode) await handle.chmod(mode.mode & 0o777)
    } finally {
      await handle.close()
    }
    const path = await gitPath(lock, environment)
    await runIdentityGit(
      ["config", "--file", path, "--replace-all", "user.name", input.name.trim()],
      cwd,
      environment
    )
    await runIdentityGit(
      ["config", "--file", path, "--replace-all", "user.email", input.email.trim()],
      cwd,
      environment
    )
    await verifyTarget?.(configuredPath, target)
    environment.signal?.throwIfAborted()
    await rename(lock, target)
    locks.delete(lock)
  } finally {
    await Promise.all([...locks].map((path) => unlink(path).catch(() => {})))
  }
}
async function configValue(args: string[], cwd: string | undefined, environment: GitIdentityEnvironment) {
  try {
    return (await runIdentityGit(["config", ...args], cwd, environment)).trim()
  } catch (error) {
    if ((error as { code?: number }).code === 1) return ""
    throw error
  }
}
export async function detectGit(environment: GitIdentityEnvironment): Promise<GitDetection> {
  try {
    const version = (await runIdentityGit(["--version"], undefined, environment)).trim()
    let executable: string
    if (environment.kind === "wsl") {
      executable = (
        await exec(
          "wsl.exe",
          [
            ...(environment.distribution ? ["--distribution", environment.distribution] : []),
            "--exec",
            "env",
            ...Object.entries(environment.env ?? {}).map(([key, value]) => `${key}=${value}`),
            "sh",
            "-c",
            "command -v git",
          ],
          { windowsHide: true, timeout: 15_000, signal: environment.signal }
        )
      ).stdout.trim()
    } else if (process.platform === "win32") {
      executable = (
        await exec("where.exe", ["git"], {
          env: { ...process.env, ...environment.env },
          windowsHide: true,
          timeout: 15_000,
          signal: environment.signal,
        })
      ).stdout
        .trim()
        .split(/\r?\n/)[0]!
    } else {
      executable = (
        await exec("sh", ["-c", "command -v git"], {
          env: { ...process.env, ...environment.env },
          timeout: 15_000,
          signal: environment.signal,
        })
      ).stdout.trim()
    }
    return {
      environment: environment.kind,
      distribution: environment.distribution,
      available: true,
      version,
      executable,
    }
  } catch (error) {
    return {
      environment: environment.kind,
      distribution: environment.distribution,
      available: false,
      error: gitIdentityErrorMessage(error),
    }
  }
}
export async function readGitIdentity(
  scope: "global" | "project",
  cwd: string | undefined,
  environment: GitIdentityEnvironment
): Promise<GitIdentity> {
  const values = await Promise.all(
    ["name", "email"].map(async (field) => {
      const configured = await configValue(
        [scope === "global" ? "--global" : "--local", "--get", `user.${field}`],
        cwd,
        environment
      )
      const effective = await configValue(
        [
          ...(scope === "global" ? ["--global"] : []),
          "--show-origin",
          "--show-scope",
          "--get",
          `user.${field}`,
        ],
        cwd,
        environment
      )
      const [configScope, origin, ...rest] = effective.split("\t")
      const variable = field === "name" ? "GIT_AUTHOR_NAME" : "GIT_AUTHOR_EMAIL"
      const override =
        environment.env?.[variable] ??
        (environment.kind === "native" ? process.env[variable] : undefined)
      return {
        configured,
        value: override ?? rest.join("\t"),
        source:
          override !== undefined
            ? "环境变量覆盖"
            : effective
              ? `${configScope === "local" ? "当前项目" : configScope === "global" ? "用户全局" : configScope} · ${origin}`
              : "未配置",
      }
    })
  )
  return {
    configuredName: values[0]!.configured,
    configuredEmail: values[1]!.configured,
    name: { value: values[0]!.value, source: values[0]!.source },
    email: { value: values[1]!.value, source: values[1]!.source },
  }
}
function validateIdentity(input: GitIdentityEdit) {
  if (
    typeof input.name !== "string" ||
    typeof input.email !== "string" ||
    typeof input.expectedName !== "string" ||
    typeof input.expectedEmail !== "string" ||
    !input.name.trim() ||
    !/^[^\s@<>]+@[^\s@<>]+$/.test(input.email) ||
    /[\r\n\x00<>]/.test(input.name) ||
    input.name.length > 200 ||
    input.email.length > 320
  ) throw new Error("请输入有效提交姓名和邮箱。")
}

export function gitIdentityErrorMessage(error: unknown): string {
  if (error instanceof Error && "cmd" in error) return "无法在所选环境执行 Git。"
  return error instanceof Error ? error.message : String(error)
}
