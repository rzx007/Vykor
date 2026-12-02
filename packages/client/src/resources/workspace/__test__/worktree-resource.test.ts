import { expect, it } from "vitest";
import { CURRENT_PROTOCOL_VERSION, VykorClient } from "../../../index.js";

it("sends a worktree ID and accepts cleanup only on the daemon's verified receipt", async () => {
  const requests: Request[] = [];
  const worktree = { id: "worktree", path: "/daemon/worktree", cleanupAllowed: true };
  let confirmed = true;
  const client = new VykorClient({ baseUrl: "http://daemon.test", fetch: async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (path === "/capabilities") return Response.json({
      serverVersion: "test", protocol: { version: CURRENT_PROTOCOL_VERSION }, features: {},
    });
    requests.push(new Request(url, init));
    if (path === "/worktrees") return Response.json({ worktrees: [worktree] });
    if (path.endsWith("/cleanup")) return Response.json({ removed: confirmed });
    return new Response(null, { status: 204 });
  } });

  await expect(client.projects.listWorktrees()).resolves.toEqual([worktree]);
  await client.projects.setWorktreeDisposable({ id: worktree.id, disposable: true });
  await client.projects.cleanupWorktree({ id: worktree.id });
  confirmed = false;
  await expect(client.projects.cleanupWorktree({ id: worktree.id })).rejects.toThrow("not confirmed");

  expect(requests.map(request => [request.method, new URL(request.url).pathname])).toEqual([
    ["GET", "/worktrees"], ["PATCH", "/worktrees/worktree/disposable"],
    ["POST", "/worktrees/worktree/cleanup"], ["POST", "/worktrees/worktree/cleanup"],
  ]);
  expect(await requests[1]!.json()).toEqual({ disposable: true });
  expect(await requests[2]!.json()).toEqual({});
});
