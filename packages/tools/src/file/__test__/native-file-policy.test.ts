import {createFileReadTool} from "../read.js";
import {createFileEditTool} from "../editing/edit.js";
import {createApplyPatchTool} from "../editing/apply-patch.js";
import {executeToolFixture} from "./../../../test-helpers/tool-host-fixture.js";
import {createFileWriteTool} from "./../write.js";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Settings } from "@vykor/host-config";
import type { ToolContext, ToolDefinition } from "@vykor/agent-contracts";
import { createWorkspaceBinding } from "@vykor/environment";
import { createExecutionEnvironment, resolveExecutionEnvironmentConfig } from "@vykor/sandbox";
import { applyPatchTool } from "../editing/apply-patch.js";
import { fileEditTool } from "../editing/edit.js";
import { HostFileOperations } from "../operations.js";
import { fileReadTool } from "../read.js";
import { sandboxPathError } from "../access/sandbox-guard.js";
import { fileWriteTool } from "../write.js";
import { createSaveAttachmentTool } from "../save-attachment.js";

const secret = "private original body\n";
const secretHash = createHash("sha256").update(secret).digest("hex");

async function inNativeEnvironment(run: (context: ToolContext, files: HostFileOperations) => Promise<void>) {
  const cwd = await mkdtemp(join(tmpdir(), "oh-native-policy-"));
  const settings: Settings = { model: "fixture", apiFormat: "openai", maxTurns: 1, permission: { mode: "default" },
    sandbox: { enabled: true, filesystem: { allowRead: ["."], allowWrite: ["."], denyRead: ["secret.txt"], denyWrite: ["blocked"] } } };
  const handle = await createExecutionEnvironment({
    config: resolveExecutionEnvironmentConfig({ surface: "desktop_managed", cwd, settings }), settings,
    binding: createWorkspaceBinding({ kind: "local", hostRoot: cwd, executionRoot: cwd }), sessionId: "fixture", userSkillsRoot: cwd,
  });
  const files = new HostFileOperations();
  try {
    await writeFile(join(cwd, "secret.txt"), secret);
    await writeFile(join(cwd, "visible.txt"), "old\n");
    await run({ cwd, settings, environment: { ...handle, files } }, files);
  } finally {
    await handle.release();
    await rm(cwd, { recursive: true, force: true });
  }
}

describe("Native environment file policy", () => {
  it("identifies managed files through a directory alias in every generic writer", async () => {
    await inNativeEnvironment(async context => {
      const config = join(context.cwd, "config");
      const alias = join(context.cwd, "settings-link");
      await mkdir(config);
      await writeFile(join(config, "AGENTS.md"), "original\n");
      await symlink(config, alias, process.platform === "win32" ? "junction" : "dir");
      vi.stubEnv("VYKOR_CONFIG_DIR", config);
      try {
        const file_path = "settings-link/AGENTS.md";
        const outcomes = await Promise.all([
          executeToolFixture(createFileWriteTool, { file_path, content: "new" }, context),
          executeToolFixture(createFileEditTool, { file_path, old_string: "original", new_string: "new" }, context),
          executeToolFixture(createApplyPatchTool, {
            patch: "--- a/settings-link/AGENTS.md\n+++ b/settings-link/AGENTS.md\n@@ -1 +1 @@\n-original\n+new\n",
          }, context),
          createSaveAttachmentTool({ settings: context.settings, readAttachment: async () => new Uint8Array([1]) })
            .execute({ file_path: "settings-link/USER.md", attachment_uri: "attachment://asset/memory.md" }, context),
        ]);
        for (const result of outcomes) expect(result).toMatchObject({ isError: true, failureKind: "policy", executionState: "not_started" });
        expect(await readFile(join(config, "AGENTS.md"), "utf8")).toBe("original\n");
        await expect(readFile(join(config, "USER.md"))).rejects.toMatchObject({ code: "ENOENT" });
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });

  it.each(["mount", "alias"] as const)("classifies the mapped host file when writing from WSL (%s)", async mode => {
    await inNativeEnvironment(async context => {
      const config = join(context.cwd, "config");
      await mkdir(config);
      const file = join(config, "USER.md");
      const physical = "/mnt/c/work/preferences/USER.md";
      const target = mode === "mount" ? physical : "/workspace/preferences/USER.md";
      const createTextExclusive = vi.fn(async () => {});
      vi.stubEnv("VYKOR_CONFIG_DIR", config);
      try {
        const environment = {
          workspace: { kind: "wsl", hostRoot: context.cwd, executionRoot: "/mnt/c/work" },
          info: { kind: "wsl", pathStyle: "posix" },
          paths: {
            resolve: async (path: string) => ({ executionPath: path, hostPath: path === physical ? file : undefined }),
            canonicalize: async () => physical,
            toHostPath: (path: string) => path === physical ? file : undefined,
          },
          files: { stat: async () => { throw Object.assign(new Error("Missing"), { code: "ENOENT" }); }, createTextExclusive },
        } as unknown as ToolContext["environment"];
        const result = await executeToolFixture(createFileWriteTool, { file_path: target, content: "new" }, {
          ...context, cwd: "/mnt/c/work", environment, settings: { ...context.settings!, sandbox: { enabled: false } },
        });
        expect(result).toMatchObject({ isError: true, failureKind: "policy", executionState: "not_started" });
        expect(createTextExclusive).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });

  it("allows an unrelated write when a managed location has no usable directory", async () => {
    await inNativeEnvironment(async context => {
      const config = join(context.cwd, "config");
      await mkdir(join(config, "data"), { recursive: true });
      await writeFile(join(config, "data", "memory"), "Not a directory.");
      vi.stubEnv("VYKOR_CONFIG_DIR", config);
      vi.stubEnv("VYKOR_DATA_DIR", join(config, "data"));
      try {
        const result = await executeToolFixture(createFileWriteTool, { file_path: "visible.txt", content: "new" }, context);
        expect(result).toMatchObject({ executionState: "completed" });
        expect(await readFile(join(context.cwd, "visible.txt"), "utf8")).toBe("new");
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });

  it("keeps relative sandbox rules anchored at the workspace for a subdirectory caller", async () => {
    await inNativeEnvironment(async context => {
      const subdirectory = join(context.cwd, "sub");
      await expect(sandboxPathError("visible.txt", subdirectory, "read", context.settings, context.environment)).resolves.toBeUndefined();
      await expect(sandboxPathError("secret.txt", subdirectory, "read", context.settings, context.environment)).resolves.toContain("denied by sandbox rule secret.txt");
    });
  });
  it("applies configuration policy after real Native path resolution", async () => {
    await inNativeEnvironment(async context => {
      expect(context.environment?.info.kind).toBe("local");
      await expect(sandboxPathError("secret.txt", context.cwd, "read", context.settings, context.environment)).resolves.toContain("Sandbox");
      await expect(sandboxPathError("blocked/new.txt", context.cwd, "write", context.settings, context.environment)).resolves.toContain("Sandbox");
      await expect(sandboxPathError("visible.txt", context.cwd, "read", context.settings, context.environment)).resolves.toBeUndefined();
    });
  });

  const readDenied: Array<[string, (host:import("../../ports/policy.js").FileToolHost)=>ToolDefinition, Record<string, unknown>]> = [
    ["Read", createFileReadTool, { file_path: "secret.txt" }],
    ["Read info_only", createFileReadTool, { file_path: "secret.txt", info_only: true }],
    ["Edit", createFileEditTool, { file_path: "secret.txt", old_string: "wrong text", new_string: "changed" }],
    ["ApplyPatch", createApplyPatchTool, { patch: "--- a/secret.txt\n+++ b/secret.txt\n@@ -1 +1 @@\n-private original body\n+changed\n" }],
  ];
  it.each(readDenied)("%s refuses denied reads before file inspection or diagnostics", async (_, tool, input) => {
    await inNativeEnvironment(async (context, files) => {
      const stat = vi.spyOn(files, "stat");
      const read = vi.spyOn(files, "readBytes");
      const result = await executeToolFixture(tool,input,context);
      expect(result).toMatchObject({ isError: true, failureKind: "policy", executionState: "not_started" });
      expect(result.metadata?.fileInfo).toBeUndefined();
      expect(JSON.stringify(result)).not.toContain(secret.trim());
      expect(JSON.stringify(result)).not.toContain(secretHash);
      expect(stat).not.toHaveBeenCalled();
      expect(read).not.toHaveBeenCalled();
      expect(await readFile(join(context.cwd, "secret.txt"), "utf8")).toBe(secret);
    });
  });

  it("Write refuses a denied existing-file read without disclosing its body or hash", async () => {
    await inNativeEnvironment(async (context, files) => {
      const read = vi.spyOn(files, "readBytes");
      const result = await executeToolFixture(host => createFileWriteTool(host), { file_path: "secret.txt", content: "changed" }, context);
      expect(result).toMatchObject({ isError: true, failureKind: "policy", executionState: "not_started" });
      expect(read).not.toHaveBeenCalled();
      expect(JSON.stringify(result)).not.toContain(secret.trim());
      expect(JSON.stringify(result)).not.toContain(secretHash);
      expect(await readFile(join(context.cwd, "secret.txt"), "utf8")).toBe(secret);
    });
  });

  it("keeps new-file creation possible when writes are allowed and reads are denied", async () => {
    await inNativeEnvironment(async (context, files) => {
      const read = vi.spyOn(files, "readBytes");
      const settings: Settings = { ...context.settings!, sandbox: { enabled: true,
        filesystem: { allowRead: ["."], allowWrite: ["."], denyRead: ["new.txt"] } } };
      const result = await executeToolFixture(host => createFileWriteTool(host), { file_path: "new.txt", content: "new body" }, { ...context, settings });
      expect(result).toMatchObject({ executionState: "completed" });
      expect(result.isError).toBeFalsy();
      expect(read).not.toHaveBeenCalled();
      expect(await readFile(join(context.cwd, "new.txt"), "utf8")).toBe("new body");
    });
  });

  it("checks the current Native read policy before reading an existing target", async () => {
    await inNativeEnvironment(async (context, files) => {
      const read = vi.spyOn(files, "readBytes");
      const settings: Settings = { ...context.settings!, sandbox: { enabled: true,
        filesystem: { allowRead: ["."], allowWrite: ["."], denyRead: ["visible.txt"] } } };
      const expected_sha256 = createHash("sha256").update("old\n").digest("hex");
      const committed = await executeToolFixture(host => createFileWriteTool(host), { file_path: "visible.txt",
        expected_sha256, content: "changed" }, { ...context, settings });
      expect(committed).toMatchObject({ isError: true, failureKind: "policy", executionState: "not_started" });
      expect(read).not.toHaveBeenCalled();
      expect(JSON.stringify(committed)).not.toContain(expected_sha256);
      expect(await readFile(join(context.cwd, "visible.txt"), "utf8")).toBe("old\n");
    });
  });

  const writeDenied: Array<[string, (host:import("../../ports/policy.js").FileToolHost)=>ToolDefinition, Record<string, unknown>]> = [
    ["Write", createFileWriteTool, { file_path: "blocked/new.txt", content: "new" }],
    ["Edit", createFileEditTool, { file_path: "blocked/existing.txt", old_string: "old", new_string: "changed" }],
    ["ApplyPatch", createApplyPatchTool, { patch: "--- /dev/null\n+++ b/blocked/new.txt\n@@ -0,0 +1 @@\n+new\n" }],
  ];
  it.each(writeDenied)("%s refuses denied writes before creating files or directories", async (_, tool, input) => {
    await inNativeEnvironment(async (context, files) => {
      const stat = vi.spyOn(files, "stat");
      const result = await executeToolFixture(tool,input,context);
      expect(result).toMatchObject({ isError: true, failureKind: "policy", executionState: "not_started" });
      expect(stat).not.toHaveBeenCalled();
      expect(await readdir(context.cwd)).toEqual(expect.arrayContaining(["secret.txt", "visible.txt"]));
      expect(await readdir(context.cwd)).not.toContain("blocked");
    });
  });

  it("keeps read-only mount constraints even with configured write allowance", async () => {
    await inNativeEnvironment(async context => {
      const environment = context.environment!;
      const readonly = { ...environment, paths: { ...environment.paths,
        resolve: async (path: string, operation: "read" | "write" | "execute") => ({ ...await environment.paths.resolve(path, operation), mountMode: "ro" as const }) } };
      await expect(sandboxPathError("visible.txt", context.cwd, "write", context.settings, readonly)).resolves.toContain("read-only mount");
      await expect(sandboxPathError("visible.txt", context.cwd, "read", context.settings, readonly)).resolves.toBeUndefined();
    });
  });

  it("explicitly refuses WSL with enabled Native sandbox policy", async () => {
    await inNativeEnvironment(async context => {
      const environment = context.environment!;
      const wsl = { ...environment, info: { ...environment.info, kind: "wsl" as const } };
      await expect(sandboxPathError("visible.txt", context.cwd, "read", context.settings, wsl)).resolves.toContain("Sandbox");
    });
  });
});
