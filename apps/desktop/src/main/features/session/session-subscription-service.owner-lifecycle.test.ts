import { afterEach, describe, expect, it, vi } from "vitest"
import type { SessionEventRecord } from "@rzx/client"
import { SessionSubscriptionService } from "./session-subscription-service"

afterEach(() => vi.useRealTimers())

function makeClient() {
  const session = (id: string) => ({
    id,
    ...(id === "child-A" || id === "fork-A" || id === "side-A" ? { parentId: "A" } : id === "child-B" ? { parentId: "B" } : {}),
    ...(id === "side-A" || id === "child-A" ? { storage: "memory" } : {}),
    cwd: "D:/repo",
    title: id,
    model: "m",
    status: "idle" as const,
    metadata: { desktop: { workspaceMode: "outside_project" },
      ...(id === "side-A" ? { fork: { sourceSessionId: "A" } } : {}),
      ...(id === "child-A" || id === "fork-A" ? { childId: "task-A" } : id === "child-B" ? { childId: "task-B" } : {}) },
    createdAt: 1,
    updatedAt: 1,
  })
  return {
    sessions: {
      getState: vi.fn(async (sessionId: string) => ({
        cursor: 1,
        session: session(sessionId),
        inputs: [],
        messages: [],
        parts: [],
        runs: [],
        attempts: [],
        permissions: [],
        tasks: sessionId === "A" || sessionId === "B" ? [{ id: `task-${sessionId}`, sessionId, type: "agent", childSessionId: `child-${sessionId}`,
          description: "worker", cwd: "D:/repo", status: "completed", metadata: {}, createdAt: 1, updatedAt: 1 }] : [],
      })),
    },
    events: {
      list: vi.fn(async () => []),
      stream: vi.fn(async function* () {
        await new Promise<never>(() => undefined)
        yield {
          id: "never",
          seq: 2,
          type: "daemon.test",
          schemaVersion: 1,
          payload: {},
          createdAt: 2,
        } satisfies SessionEventRecord
      }),
    },
  }
}

function makeWebContents(id = 77) {
  return { id, once: vi.fn(), isDestroyed: () => false, send: vi.fn() }
}

it("gives image reads only to the live root and its verified side chat", async () => {
  vi.useFakeTimers()
  const service = new SessionSubscriptionService()
  const client = makeClient()
  const owner = makeWebContents()
  try {
    await service.openSession(client as never, owner as never, "A")
    expect(service.bindings.getImageSessionToken(77, "A")).toBeDefined()
    await service.openAuxSession(client as never, owner as never, { subscriptionId: "side-chat:impostor", sessionId: "child-A" })
    expect(service.bindings.getImageSessionToken(77, "child-A")).toBeUndefined()
    await service.openAuxSession(client as never, owner as never, { subscriptionId: "side-chat:one:check", sessionId: "side-A" })
    expect(service.bindings.getImageSessionToken(77, "side-A")).toBeUndefined()
    await service.openAuxSession(client as never, owner as never, { subscriptionId: "side-chat:one", sessionId: "side-A" })
    const token = service.bindings.getImageSessionToken(77, "side-A")
    expect(token).toBeDefined()
    expect(service.bindings.getImageSessionToken(78, "side-A")).toBeUndefined()
    await service.openSession(client as never, owner as never, "A")
    expect(token?.aborted).toBe(true)
    expect(service.bindings.getImageSessionToken(77, "side-A")).toBeDefined()
    expect(service.bindings.getImageSessionToken(77, "side-A")).not.toBe(token)
    await service.openSession(client as never, owner as never, "B")
    expect(service.bindings.getImageSessionToken(77, "side-A")).toBeUndefined()
  } finally {
    service.clearAll()
  }
})

describe("session subscription owner lifecycle", () => {
  it.each(["fork", "task-kind", "task-owner", "task-child", "child-id"])("rejects Agents details ownership when actual worker evidence is %s", async mismatch => {
    const client = makeClient(); const owner = makeWebContents(); const service = new SessionSubscriptionService();
    const readState = client.sessions.getState.getMockImplementation()!;
    client.sessions.getState.mockImplementation(async sessionId => {
      const snapshot = await readState(sessionId);
      const task = snapshot.tasks[0];
      if (sessionId === "A" && task) {
        if (mismatch === "task-kind") task.type = "shell";
        if (mismatch === "task-owner") task.sessionId = "B";
        if (mismatch === "task-child") task.childSessionId = "other";
      }
      if (mismatch === "child-id" && sessionId === "child-A") snapshot.session.metadata.childId = "wrong";
      return snapshot;
    });
    const source = mismatch === "fork" ? "fork-A" : "child-A";
    try {
      await service.openSession(client as never, owner as never, "A");
      await service.openAuxSession(client as never, owner as never, { subscriptionId: "agents:details", sessionId: source });
      expect(service.bindings.getOwnerSessionToken(77, source)).toBeUndefined();
    } finally { service.clearAll(); }
  });
  it("grants child UI ownership only to the current root's exact open Agents details subscription", async () => {
    const service = new SessionSubscriptionService();
    const client = makeClient(); const owner = makeWebContents();
    const observed: string[] = [];
    service.onOwnerSnapshot((_ownerId, view) => { observed.push(view.session.id); });
    try {
      await service.openSession(client as never, owner as never, "A");
      const rootToken = service.bindings.getOwnerSessionToken(77, "A");
      expect(rootToken).toBeDefined();
      await service.openAuxSession(client as never, owner as never, { subscriptionId: "side-chat", sessionId: "child-A" });
      expect(service.bindings.getOwnerSessionToken(77, "child-A")).toBeUndefined();
      await service.openAuxSession(client as never, owner as never, { subscriptionId: "agents:details", sessionId: "child-B" });
      expect(service.bindings.getOwnerSessionToken(77, "child-B")).toBeUndefined();
      await service.openAuxSession(client as never, owner as never, { subscriptionId: "agents:details", sessionId: "child-A" });
      const childToken = service.bindings.getOwnerSessionToken(77, "child-A");
      expect(childToken).toBeDefined();
      expect(service.bindings.getOwnerSessionToken(78, "child-A")).toBeUndefined();
      expect(observed).toContain("child-A");
      await service.openSession(client as never, owner as never, "A");
      expect(rootToken?.aborted).toBe(true);
      expect(service.bindings.getOwnerSessionToken(77, "A")).toBeDefined();
      expect(childToken?.aborted).toBe(true);
      expect(service.bindings.getOwnerSessionToken(77, "child-A")).toBeDefined();
      service.closeAuxSession(77, { subscriptionId: "agents:details" });
      expect(service.bindings.getOwnerSessionToken(77, "child-A")).toBeUndefined();
      expect(rootToken?.aborted).toBe(true);
      expect(service.bindings.getOwnerSessionToken(77, "A")).toBeDefined();
      await service.openAuxSession(client as never, owner as never, { subscriptionId: "agents:details", sessionId: "child-A" });
      expect(service.bindings.getOwnerSessionToken(77, "child-A")).not.toBe(childToken);
      await service.openSession(client as never, owner as never, "B");
      expect(service.bindings.getOwnerSessionToken(77, "child-A")).toBeUndefined();
      await service.openSession(client as never, owner as never, "A");
      expect(service.bindings.getOwnerSessionToken(77, "child-A")).toBeUndefined();
    } finally { service.clearAll(); }
  });
  it("keeps the same worker through task completion/resync and retires its bridge when the task proof disappears", async () => {
    const client = makeClient(); const owner = makeWebContents(); const service = new SessionSubscriptionService();
    const readState = client.sessions.getState.getMockImplementation()!;
    let status = "running"; let includeTask = true;
    client.sessions.getState.mockImplementation(async sessionId => {
      const snapshot = await readState(sessionId);
      if (sessionId === "A") {
        if (!includeTask) snapshot.tasks = [];
        else snapshot.tasks[0]!.status = status;
      }
      return snapshot;
    });
    try {
      await service.openSession(client as never, owner as never, "A");
      await service.openAuxSession(client as never, owner as never, { subscriptionId: "agents:details", sessionId: "child-A" });
      const workerToken = service.bindings.getOwnerSessionToken(77, "child-A");
      expect(workerToken).toBeDefined();
      status = "completed";
      await service.openSession(client as never, owner as never, "A");
      expect(workerToken?.aborted).toBe(true);
      expect(service.bindings.getOwnerSessionToken(77, "child-A")).toBeDefined();
      includeTask = false;
      await service.openSession(client as never, owner as never, "A");
      expect(service.bindings.getOwnerSessionToken(77, "child-A")).toBeUndefined();
      expect(owner.send).toHaveBeenCalledWith("session:image-access-revoked", "child-A");
    } finally { service.clearAll(); }
  });
  it("每个 webContents 只注册一次 destroyed 回收钩子", async () => {
    const client = makeClient()
    const webContents = makeWebContents()
    const service = new SessionSubscriptionService()

    await service.openSession(client as never, webContents as never, "A")
    await service.openSession(client as never, webContents as never, "B")
    await service.openSession(client as never, webContents as never, "C")

    const destroyedRegistrations = webContents.once.mock.calls.filter(
      ([event]) => event === "destroyed"
    )
    expect(destroyedRegistrations).toHaveLength(1)
    service.clearAll()
  })

  it("destroyed 钩子仍然回收该 owner 的订阅", async () => {
    const client = makeClient()
    const webContents = makeWebContents()
    const service = new SessionSubscriptionService()

    await service.openSession(client as never, webContents as never, "A")
    await service.openSession(client as never, webContents as never, "B")
    expect(service.hasPrimary(77, "B")).toBe(true)

    const registration = webContents.once.mock.calls.find(([event]) => event === "destroyed")
    expect(registration).toBeDefined()
    const handler = registration![1] as () => void
    handler()

    expect(service.hasPrimary(77, "B")).toBe(false)
    service.clearAll()
  })
})
