import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CURRENT_PROTOCOL_VERSION, PROTOCOL_VERSION_HEADER } from "@vykor/protocol";
import { expect, it, vi } from "vitest";

import { startVykorDaemon } from "../../daemon/default-daemon.js";

it("reads actual project rules and memory and checks the previous config before writing", async () => {
  const root = await mkdtemp(join(tmpdir(), "vykor-personalization-http-"));
  const token = "management-fixture";
  const cwd = join(root, "daemon-project");
  const rules = join(cwd, "AGENTS.md");
  let daemon: Awaited<ReturnType<typeof startVykorDaemon>> | undefined;
  vi.stubEnv("VYKOR_CONFIG_DIR", join(root, "config"));
  vi.stubEnv("VYKOR_DATA_DIR", join(root, "data"));
  try {
    await mkdir(cwd);
    await writeFile(rules, "The daemon project rules.");
    daemon = await startVykorDaemon({ token, storePath: join(root, "store.db"), logger: () => {}, deferBackgroundActivation: true });
    const call = (path: string, method = "GET", body?: object) => fetch(`${daemon!.listen.url}${path}`, {
      method, headers: { authorization: `Bearer ${token}`, [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION),
        ...(body && { "content-type": "application/json" }) },
      ...(body && { body: JSON.stringify(body) }),
    });
    const { project } = await (await call("/projects/inspect", "POST", { path: cwd })).json() as { project: { id: string } };
    expect((await call("/memory", "POST", { cwd, content: "Project fixture memory" })).status).toBe(201);
    const path = "/settings/personalization";
    const projectPath = `${path}?projectId=${encodeURIComponent(project.id)}`;
    const currentResponse = await call(projectPath);
    expect(currentResponse.status).toBe(200);
    const current = await currentResponse.json() as { effective: Record<string, unknown> };
    expect(current).toMatchObject({
      configured: null, projectId: project.id, projectPath: cwd, rules: expect.arrayContaining([rules]),
      entries: [expect.objectContaining({ content: expect.stringContaining("Project fixture memory") })], managementAvailable: true,
    });
    const input = { projectId: project.id, expected: null, value: { ...current.effective, autoDreamMinHours: 48 } };
    const changed = await call(path, "PATCH", input);
    expect(changed.status).toBe(200);
    expect(await changed.json()).toMatchObject({ configured: { autoDreamMinHours: 48 }, sources: { autoDreamMinHours: "当前项目" } });
    expect((await call(path, "PATCH", input)).status).toBe(409);
    expect((await call(`${path}?projectId=unknown-project`)).status).toBe(404);
  } finally {
    await daemon?.server.close();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});
