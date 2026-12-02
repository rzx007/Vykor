import { expect, it } from "vitest";
import { CURRENT_PROTOCOL_VERSION, VykorClient } from "../../../index.js";

it("asks the daemon to inspect and update the original project workspace", async () => {
  const requests: unknown[] = [];
  const signal = new AbortController().signal;
  const path = "/agent workspace";
  const project = { id: "project/1", name: "workspace", path, available: true };
  const git = { git: true, branch: "main", branches: ["main", "next"] };
  const client = new VykorClient({
    baseUrl: "http://daemon.test",
    token: "manager",
    fetch: async (url, init) => {
      const request = new Request(url, init);
      const { pathname, search } = new URL(request.url);
      if (pathname === "/capabilities") {
        return Response.json({ serverVersion: "test", protocol: { version: CURRENT_PROTOCOL_VERSION }, features: {} });
      }
      requests.push([request.method, pathname + search, request.body ? await request.json() : undefined]);
      expect(init?.signal).toBe(signal);
      expect(request.headers.get("authorization")).toBe("Bearer manager");
      return Response.json({ projects: [project], project, ...git });
    },
  });
  const options = { signal };
  await expect(client.projects.list({ includeArchived: true, signal })).resolves.toEqual([project]);
  await expect(client.projects.inspect({ path }, options)).resolves.toMatchObject({ project, ...git });
  await expect(client.projects.rename({ projectId: project.id, name: "next" }, options)).resolves.toEqual(project);
  await expect(client.projects.checkoutBranch({ path, branch: "next" }, options)).resolves.toMatchObject({ project, ...git });
  await expect(client.projects.createBranch({ path, branch: "new" }, options)).resolves.toMatchObject({ project, ...git });
  await expect(client.projects.gitState({ path }, options)).resolves.toMatchObject(git);
  await client.projects.gitSettings({ projectId: project.id, environment: "wsl" }, options);
  const identity = { projectId: project.id, environment: "wsl", scope: "project", target: "original",
    name: "New", email: "new@example.com", expectedName: "Old", expectedEmail: "old@example.com" } as const;
  await client.projects.updateGitIdentity(identity, options);
  expect(requests).toEqual([
    ["GET", "/projects?includeArchived=true", undefined],
    ["POST", "/projects/inspect", { path }],
    ["PATCH", "/projects/project%2F1", { name: "next" }],
    ["POST", "/projects/branches/checkout", { path, branch: "next" }],
    ["POST", "/projects/branches/create", { path, branch: "new" }],
    ["GET", "/projects/git?path=%2Fagent+workspace", undefined],
    ["GET", "/projects/git/settings?projectId=project%2F1&environment=wsl", undefined],
    ["PATCH", "/projects/git/identity", identity],
  ]);
});

it("passes only the remote session and selected file to structured Git reads", async () => {
  const requests: string[] = [];
  const client = new VykorClient({
    baseUrl: "http://daemon.test",
    fetch: async (url) => {
      const { pathname, search } = new URL(String(url));
      if (pathname === "/capabilities") {
        return Response.json({ serverVersion: "test", protocol: { version: CURRENT_PROTOCOL_VERSION }, features: {} });
      }
      requests.push(pathname + search);
      return Response.json({});
    },
  });
  await client.development.isRepository({ sessionId: "session/1" });
  await client.development.changes({ sessionId: "session/1", scope: "unstaged", ignoreWhitespace: false });
  await client.development.fileDiff({
    sessionId: "session/1", path: "src/test file.ts", status: "modified", scope: "staged", ignoreWhitespace: true,
  });
  expect(requests).toEqual([
    "/git/workspace?sessionId=session%2F1",
    "/git/changes?sessionId=session%2F1&scope=unstaged",
    "/git/file-diff?sessionId=session%2F1&path=src%2Ftest+file.ts&status=modified&scope=staged&ignoreWhitespace=true",
  ]);
});
