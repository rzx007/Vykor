import { loadSettings, type Settings } from "@vykor/host-config";
import type { ExecutionEnvironmentHandle } from "@vykor/environment";
import {
  resolveSandboxPolicy,
  validateSandboxPath,
  type SandboxOperation,
  type SandboxPathValidationResult,
} from "@vykor/sandbox";

export async function sandboxPathDecision(
  filePath: string,
  cwd: string,
  operation: SandboxOperation,
  settingsOverride?: Settings,
  approvedPaths?: readonly string[],
): Promise<SandboxPathValidationResult | undefined> {
  const settings = settingsOverride ?? await loadSettings();
  const policy = resolveSandboxPolicy({ cwd, settings });
  const denyPaths = operation === "read" ? policy.filesystem.denyRead : policy.filesystem.denyWrite;
  if (!policy.enabled && denyPaths.length === 0) return undefined;

  return validateSandboxPath(filePath, {
    sandboxRoot: cwd,
    operation,
    policy,
    ...(approvedPaths?.length ? { extraAllowedRoots: [...approvedPaths] } : {}),
  });
}

export async function sandboxPathError(
  filePath: string,
  cwd: string,
  operation: SandboxOperation,
  settingsOverride?: Settings,
  environment?: ExecutionEnvironmentHandle,
  approvedPaths?: readonly string[],
): Promise<string | undefined> {
  if (environment) {
    const result = await environment.paths.resolve(filePath, operation);
    if (operation === "write" && result.mountMode === "ro") {
      return `Sandbox: path is on a read-only mount: ${result.executionPath}`;
    }
    filePath = result.executionPath;
  }
  const settings = settingsOverride ?? await loadSettings();
  if (environment?.info?.kind === "wsl" && settings.sandbox?.enabled) {
    return "Sandbox: WSL cannot currently be combined with the configured local sandbox";
  }
  const result = await sandboxPathDecision(filePath, environment?.workspace.hostRoot ?? cwd, operation, settings, approvedPaths);
  if (!result) return undefined;
  return result.allowed ? undefined : `Sandbox: ${result.reason}`;
}
