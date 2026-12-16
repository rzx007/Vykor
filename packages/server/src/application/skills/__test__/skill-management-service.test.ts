import {
  mkdtemp,
  mkdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSkillManagementService } from "../skill-management-service.js";

const temporaryDirectories: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  );
});

describe("SkillManagementService", () => {
  it("renders builtin create instructions with its explicit personal skills directory", async () => {
    const root = await temp();
    const configDir = join(root, "embedded-config");
    const service = createSkillManagementService({ projects: { list: () => [] }, configDir, standardSkillsDirs: [] });
    const snapshot = await service.list();
    const create = required(snapshot.skills, "create-skill");
    expect(create.content).toContain(`${join(configDir, "skills").replaceAll("\\", "/")}/<skill-name>/`);
    expect(create.description).not.toContain("~/.vykor/skills");
  });
  it("quietly skips removed project directories without hiding available skills", async () => {
    const root = await temp();
    const project = join(root, "valid");
    const configDir = join(root, "config");
    const managed = join(configDir, "workspaces", "2026-09-09", "managed");
    await skill(join(managed, ".vykor", "skills", "internal.md"), "internal");
    const file = join(root, "not-a-directory");
    await writeFile(file, "file");
    await skill(join(project, ".vykor", "skills", "valid.md"), "valid");
    const registered = [
      { name: "Removed", path: join(root, "missing") },
      { name: "Invalid parent", path: join(file, "child") },
      { name: "File", path: file },
      { name: "Valid", path: project },
      { name: "Managed", path: managed },
    ];
    const service = createSkillManagementService({ projects: { list: () => registered },
      configDir, standardSkillsDirs: [], bundledSkills: [bundled("builtin")] });
    const snapshot = await service.list();
    expect(snapshot.warnings).toEqual([]);
    expect(snapshot.projects).toEqual([{ name: "Valid", path: project }]);
    expect(snapshot.skills.map(item => item.name)).toEqual(["builtin", "valid"]);
    expect(registered).toHaveLength(5);
  });
  it("excludes legacy outside-project workspaces from installed skills and their project tabs", async () => {
    const root = await temp();
    const oneDrive = join(root, "OneDrive");
    vi.stubEnv("OneDrive", oneDrive);
    const legacyRoot = join(oneDrive, "Documents", "Vykor", "2026-09-09");
    const temporary = join(legacyRoot, "x1");
    const emptyTemporary = join(legacyRoot, "x2");
    const project = join(root, "projects", "x1");
    await skill(join(temporary, ".vykor", "skills", "temporary.md"), "temporary");
    await mkdir(emptyTemporary);
    await skill(join(project, ".vykor", "skills", "release.md"), "release");
    const service = createSkillManagementService({
      projects: { list: () => [
        { name: "x1", path: temporary },
        { name: "x2", path: emptyTemporary },
        { name: "x1", path: project },
      ] },
      configDir: join(root, "config"),
      standardSkillsDirs: [],
      bundledSkills: [],
    });

    const snapshot = await service.list();

    expect(snapshot.projects).toEqual([{ name: "x1", path: project }]);
    expect(snapshot.skills.map(({ name }) => name)).toEqual(["release"]);
  });
  it("discovers registered project, agent, standard, personal, and bundled skills", async () => {
    const root = await temp();
    const project = join(root, "project");
    const config = join(root, "config");
    const standardAgents = join(root, ".agents", "skills");
    const standardConfig = join(root, ".config", "agents", "skills");
    await skill(join(project, ".agents", "skills", "agent.md"), "agent");
    await skill(
      join(project, ".claude", "skills", "claude", "SKILL.md"),
      "claude",
    );
    await skill(
      join(project, ".vykor", "skills", "project.md"),
      "project",
    );
    await skill(join(config, "skills", "personal.md"), "personal");
    await skill(join(standardAgents, "standard-a.md"), "standard-a");
    await skill(join(standardConfig, "standard-b.md"), "standard-b");
    const service = createSkillManagementService({
      projects: { list: () => [{ name: "Project", path: project }] },
      configDir: config,
      standardSkillsDirs: [standardAgents, standardConfig],
      bundledSkills: [bundled("builtin")],
    });

    const snapshot = await service.list();

    expect(
      snapshot.skills.map((item) => [item.name, item.source, item.readOnly]),
    ).toEqual([
      ["builtin", "bundled", true],
      ["agent", "agent", true],
      ["claude", "agent", true],
      ["project", "project", false],
      ["standard-a", "standard", true],
      ["standard-b", "standard", true],
      ["personal", "personal", false],
    ]);
    const standard = required(snapshot.skills, "standard-a");
    await expect(
      service.remove({ id: standard.id, expectedContent: standard.content }),
    ).rejects.toThrow(/只读/);
  });

  it("uses the authoritative project catalog and keeps VK global skills personal", async () => {
    const root = await temp();
    const config = join(root, ".vykor");
    await skill(join(config, "skills", "global.md"), "global");
    await skill(
      join(root, "unregistered", ".vykor", "skills", "hidden.md"),
      "hidden",
    );
    const service = createSkillManagementService({
      projects: { list: () => [{ name: "Home", path: root }] },
      configDir: config,
      bundledSkills: [],
    });

    const snapshot = await service.list();

    expect(
      snapshot.skills.find((item) => item.name === "global"),
    ).toMatchObject({ source: "personal" });
    expect(snapshot.skills.some((item) => item.name === "hidden")).toBe(false);
  });

  it("rejects readonly, stale, forged, and symlink-escaped removals", async () => {
    const root = await temp();
    const project = join(root, "project");
    const outside = join(root, "outside");
    const linked = join(project, ".vykor", "skills");
    await mkdir(dirname(linked), { recursive: true });
    await mkdir(outside, { recursive: true });
    await symlink(
      outside,
      linked,
      process.platform === "win32" ? "junction" : "dir",
    );
    const escapedContent = await skill(join(outside, "escaped.md"), "escaped");
    const service = createSkillManagementService({
      projects: { list: () => [{ name: "Project", path: project }] },
      configDir: join(root, "config"),
      bundledSkills: [bundled("builtin")],
    });
    const snapshot = await service.list();
    const builtin = required(snapshot.skills, "builtin");
    const escaped = required(snapshot.skills, "escaped");

    await expect(
      service.remove({ id: builtin.id, expectedContent: builtin.content }),
    ).rejects.toThrow(/只读/);
    await expect(
      service.remove({ id: "forged", expectedContent: "" }),
    ).rejects.toThrow(/找不到/);
    await expect(
      service.remove({ id: escaped.id, expectedContent: escapedContent }),
    ).rejects.toThrow(/符号链接|范围/);
  });

  it("deletes only the current writable entry file", async () => {
    const root = await temp();
    const config = join(root, "config");
    const file = join(config, "skills", "personal", "SKILL.md");
    const content = await skill(file, "personal");
    const reference = join(dirname(file), "reference.md");
    await writeFile(reference, "keep", "utf8");
    const service = createSkillManagementService({
      projects: { list: () => [] },
      configDir: config,
      bundledSkills: [],
    });
    const item = required((await service.list()).skills, "personal");
    await writeFile(file, markdown("personal", "changed"), "utf8");
    await expect(
      service.remove({ id: item.id, expectedContent: content }),
    ).rejects.toThrow(/修改/);
    const current = await readFile(file, "utf8");
    await service.remove({ id: item.id, expectedContent: current });
    await expect(stat(file)).rejects.toThrow();
    expect(await readFile(reference, "utf8")).toBe("keep");
  });
});

async function temp(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "vykor-skill-service-"));
  temporaryDirectories.push(path);
  return path;
}
async function skill(path: string, name: string): Promise<string> {
  const content = markdown(name);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content, "utf8");
  return content;
}
function markdown(name: string, body = "body"): string {
  return `---\nname: ${name}\ndescription: ${name} description\n---\n\n${body}\n`;
}
function bundled(name: string) {
  return {
    name,
    description: `${name} description`,
    content: markdown(name),
    path: "",
  };
}
function required<T extends { name: string }>(items: T[], name: string): T {
  const item = items.find((candidate) => candidate.name === name);
  if (!item) throw new Error(`missing ${name}`);
  return item;
}
