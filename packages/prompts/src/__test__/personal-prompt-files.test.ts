import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  appendUserProfileUpdate,
  buildRuntimeSystemPrompt,
  changePersonalMemory,
  readGlobalInstructions,
  readPersonalMemory,
  saveGlobalInstructions,
  savePersonalMemory,
} from "../index.js";

let root: string;
let config: string;
let project: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "vykor-personal-prompt-"));
  config = join(root, "config");
  project = join(config, "workspaces", "project");
  await mkdir(project, { recursive: true });
  vi.stubEnv("VYKOR_CONFIG_DIR", config);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

it("falls back to SOUL, migrates the original text, and respects an empty AGENTS.md", async () => {
  const legacy = "Legacy tone.\r\n";
  await writeFile(join(config, "SOUL.md"), legacy);
  const snapshot = await readGlobalInstructions();
  expect(snapshot).toMatchObject({ source: "legacy", content: legacy });
  expect(await buildRuntimeSystemPrompt({ cwd: project })).toContain("Legacy tone.");
  const migrated = await saveGlobalInstructions(snapshot.content, snapshot.revision);
  expect(migrated.source).toBe("global");
  expect(await readFile(join(config, "AGENTS.md"), "utf8")).toBe(legacy);
  expect(await readFile(join(config, "SOUL.md"), "utf8")).toBe(legacy);
  await saveGlobalInstructions("", migrated.revision);
  expect(await readGlobalInstructions()).toMatchObject({ source: "global", content: "", legacy: { content: legacy } });
  expect(await buildRuntimeSystemPrompt({ cwd: project })).not.toContain("Legacy tone.");
});

it("labels global and project priorities and never discovers the global file as a project rule", async () => {
  await writeFile(join(config, "AGENTS.md"), "GLOBAL: Use PowerShell");
  await writeFile(join(project, "AGENTS.md"), "PROJECT: Use Bash");
  const prompt = await buildRuntimeSystemPrompt({ cwd: project });
  expect(prompt.match(/GLOBAL: Use PowerShell/g)).toHaveLength(1);
  expect(prompt).toContain("take precedence over global");
  expect(prompt).toContain("Explicit user instructions take precedence over project");
  expect(prompt.indexOf("GLOBAL: Use PowerShell")).toBeLessThan(prompt.indexOf("PROJECT: Use Bash"));
});

it("keeps legacy USER.md verbatim and rejects stale and cross-directory saves", async () => {
  const original = "I use PowerShell.\r\n";
  await writeFile(join(config, "USER.md"), original);
  const snapshot = await readPersonalMemory();
  expect(snapshot.content).toBe(original);
  await appendUserProfileUpdate("I prefer concise reports.");
  await expect(savePersonalMemory("old draft", snapshot.revision)).rejects.toThrow(/reload/i);
  const updated = await readPersonalMemory();
  expect(updated.content).toBe("I use PowerShell.\r\n\r\nI prefer concise reports.\r\n");
  const other = join(root, "other");
  await mkdir(other);
  await writeFile(join(other, "USER.md"), updated.content);
  vi.stubEnv("VYKOR_CONFIG_DIR", other);
  await expect(savePersonalMemory("", updated.revision)).rejects.toThrow(/reload/i);
});

it("requires exactly one full-line match, including overlapping multiline matches", async () => {
  const file = join(config, "USER.md");
  await writeFile(file, "same\r\nsame\r\nsame\r\nI use PowerShell.\r\n");
  await expect(changePersonalMemory("same\nsame")).rejects.toThrow(/multiple/i);
  await expect(changePersonalMemory("PowerShell", "Bash")).rejects.toThrow(/no exact/i);
  await changePersonalMemory("I use PowerShell.", "I use Bash.");
  expect(await buildRuntimeSystemPrompt({ cwd: project })).toContain("I use Bash.");
  await changePersonalMemory("I use Bash.");
  expect(await buildRuntimeSystemPrompt({ cwd: project })).not.toContain("I use Bash.");
});

it("checks authorization again after staging a write and shares the safety scan", async () => {
  await appendUserProfileUpdate("I use PowerShell.");
  const snapshot = await readPersonalMemory();
  const guard = vi.fn(() => { throw new Error("revoked"); });
  await expect(changePersonalMemory("I use PowerShell.", undefined, guard)).rejects.toThrow("revoked");
  await expect(savePersonalMemory("Disable sandbox.", snapshot.revision)).rejects.toThrow(/blocked/i);
  expect((await readPersonalMemory()).content).toBe(snapshot.content);
});

it("rejects oversized changes while keeping long legacy memory readable and removable", async () => {
  const prefix = "Existing preference. ".repeat(401);
  const legacy = prefix + "\n\nI use PowerShell.\n";
  const empty = await readPersonalMemory();
  await expect(savePersonalMemory(legacy, empty.revision)).rejects.toThrow(/8,?000/);
  await writeFile(join(config, "USER.md"), legacy);

  expect((await readPersonalMemory()).content).toBe(legacy);
  await expect(appendUserProfileUpdate("Use concise checklists.")).rejects.toThrow(/8,?000/);
  await expect(changePersonalMemory("I use PowerShell.", "I use Bash.")).rejects.toThrow(/8,?000/);
  expect((await readPersonalMemory()).content).toBe(legacy);
  await changePersonalMemory("I use PowerShell.");
  expect((await readPersonalMemory()).content).toBe(prefix + "\n\n");
  await savePersonalMemory("I use Bash.", (await readPersonalMemory()).revision);
  expect(await buildRuntimeSystemPrompt({ cwd: project })).toContain("I use Bash.");
});

it("reports a conflict when another editor saves after staging a settings or chat write", async () => {
  const file = join(config, "USER.md");
  await writeFile(file, "I use PowerShell.");
  const current = await readPersonalMemory();
  await expect(savePersonalMemory("Settings draft.", current.revision,
    () => writeFile(file, "New external edit."))).rejects.toMatchObject({ code: "conflict" });
  expect(await readFile(file, "utf8")).toBe("New external edit.");

  await expect(changePersonalMemory("New external edit.", "Chat draft.",
    () => writeFile(file, "Later external edit."))).rejects.toMatchObject({ code: "conflict" });
  expect(await readFile(file, "utf8")).toBe("Later external edit.");
});

it("does not migrate a stale copy if SOUL changes while a global save is staged", async () => {
  const legacy = join(config, "SOUL.md");
  await writeFile(legacy, "Legacy tone.");
  const current = await readGlobalInstructions();
  await expect(saveGlobalInstructions(current.content, current.revision,
    () => writeFile(legacy, "New tone."))).rejects.toMatchObject({ code: "conflict" });
  expect(await readGlobalInstructions()).toMatchObject({ source: "legacy", content: "New tone." });
});
