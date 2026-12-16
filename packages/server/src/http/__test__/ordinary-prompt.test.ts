import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { hostPathToWslPath } from "@vykor/sandbox";
import { CURRENT_PROTOCOL_VERSION, PROTOCOL_VERSION_HEADER } from "@vykor/protocol";
import { VykorHttpServer } from "../server.js";
import { openDesktopDocument } from "./desktop-document-fixture.js";

it("only admits scoped prompts with explicit permission and recovers the same receipt after restart", async () => {
  const root = mkdtempSync(join(tmpdir(), "vykor-ordinary-prompt-"));
  const token = "instance";
  const storePath = join(root, "sessions.db");
  const start = async () => {
    const server = new VykorHttpServer({ storePath, token, logger: () => {} });
    await server.listen();
    return server;
  };
  let server = await start();
  const origin = "http://127.0.0.1:44100";
  const request = (path: string, credential: string, body?: object) =>
    server.app.request(path, {
      ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
      headers: {
        [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION),
        authorization: `Bearer ${credential}`,
        ...(credential === token ? {} : { origin }),
      },
    });
  const grant = async (projectId: string, operations?: string[]) => {
    const response = await request("/session-access", token, { projectIds: [projectId], origin, operations });
    expect(response.status).toBe(201);
    return (await response.json()).token as string;
  };
  try {
    const cwd = join(root, "project");
    mkdirSync(cwd);
    const project = await server.application.projects.inspect(cwd);
    const session = server.application.commands.createSession({ cwd, projectId: project.id, model: "test" });
    const path = `/sessions/${session.id}/prompts`;
    const writer = await grant(project.id, ["prompt", "prompt.reconcile"]);
    const reader = await grant(project.id);
    const libraryID = (await (await request("/session-sidebar/library", writer)).json()).id;
    const id = "ordinary-" + randomUUID();
    const body = { id, libraryID, items: [{ type: "text", text: "Original" }] };
    const reconcile = path + "/" + id + "/reconcile";
    expect(await (await request(reconcile, writer, body)).json()).toEqual({ status: "not_admitted" });
    expect((await request(path, reader, body)).status).toBe(403);
    expect((await request(path, writer, { ...body, libraryID: "different-library" })).status).toBe(409);
    expect((await request(path, writer, { ...body, runMetadata: { nativeImageChat: true } })).status).toBe(400);
    expect((await request(path, writer, { ...body, appContextIDs: [randomUUID()] })).status).toBe(403);
    const rich = { ...body, id: "ordinary-" + randomUUID(), interactiveUiEnabled: true,
      items: [{ type: "context", kind: "conversation", id: session.id, displayName: "Current" }, ...body.items] };
    expect((await request(path, writer, rich)).status).toBe(202);
    expect(server.store.conversations.getInput(rich.id)).toMatchObject({
      items: rich.items, metadata: { replyPresentation: "vykor-ui-v1" },
    });
    expect((await request(path, writer, { ...rich, id: "ordinary-" + randomUUID(),
      items: [{ ...rich.items[0], id: "another-session" }, ...body.items] })).status).toBe(403);
    const draftId = randomUUID();
    const uploaded = await server.app.request(`/attachments/drafts/${draftId}`, { method: "POST", body: "fixture text", headers: {
      [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION), authorization: `Bearer ${writer}`, origin,
      "x-vykor-filename": "fixture.txt", "content-type": "text/plain",
    } });
    expect(uploaded.status).toBe(201);
    const asset = await uploaded.json();
    const withAttachment = { ...body, id: "ordinary-" + randomUUID(), attachments: [{ assetId: asset.id }],
      attachmentDraftIDs: [draftId] };
    const otherWriter = await grant(project.id, ["prompt", "prompt.reconcile"]);
    const draftPath = `/attachments/drafts/assets/${asset.id}/content`;
    const persistedPath = `/sessions/${session.id}/attachments/${asset.id}/content`;
    expect(await (await request(draftPath, writer)).text()).toBe("fixture text");
    expect((await request(draftPath, otherWriter)).status).toBe(404);
    expect((await request(`/attachments/${asset.id}/content`, writer)).status).toBe(403);
    expect((await request(persistedPath, writer)).status).toBe(404);
    expect((await request(path, otherWriter, withAttachment)).status).toBe(403);
    expect((await request(path, writer, { ...withAttachment, attachmentDraftIDs: [randomUUID()] })).status).toBe(403);
    expect((await request(path, writer, withAttachment)).status).toBe(202);
    expect(server.store.conversations.getInput(withAttachment.id)?.attachments).toMatchObject([{ assetId: asset.id }]);
    expect(await (await request(persistedPath, otherWriter)).text()).toBe("fixture text");
    const otherSession = server.application.commands.createSession({ cwd, projectId: project.id, model: "test" });
    const systemMessage = server.store.conversations.createMessage({ sessionId: otherSession.id, role: "system" });
    server.store.conversations.upsertMessagePart({ id: "hidden-file", sessionId: otherSession.id,
      type: "attachment", status: "completed", assetId: asset.id, messageId: systemMessage.id });
    expect((await request(`/sessions/${otherSession.id}/attachments/${asset.id}/content`, otherWriter)).status).toBe(404);
    const responses = await Promise.all([request(path, writer, body), request(path, writer, body)]);
    for (const response of responses) {
      const receipt = await response.json();
      expect(response.status, JSON.stringify(receipt)).toBe(202);
      expect(receipt).toMatchObject({ status: "admitted", sessionID: session.id, inputID: id });
    }
    expect((await request(path, writer, { ...body, items: [{ type: "text", text: "Edited" }] })).status).toBe(409);
    const state = await (await request(`/sessions/${session.id}/state`, writer)).json();
    expect(state.inputs.map((input: { id: string }) => input.id)).toEqual([rich.id, withAttachment.id, id]);
    await server.close();
    server = await start();
    const renewed = await grant(project.id, ["prompt", "prompt.reconcile"]);
    expect(await (await request(reconcile, renewed, body)).json()).toMatchObject({
      status: "admitted", sessionID: session.id, inputID: id,
    });
  } finally {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("creates a project session once and reconciles the original request without warming it again", async () => {
  const root = mkdtempSync(join(tmpdir(), "vykor-ordinary-create-"));
  const server = new VykorHttpServer({ storePath: join(root, "sessions.db"), token: "instance",
    getSettingsForCwd: async () => ({ model: "project-model" }) as never, logger: () => {} });
  await server.listen();
  const call = (path: string, token: string, body?: object) => server.app.request(path, {
    ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
    headers: { [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION), authorization: `Bearer ${token}` },
  });
  try {
    const cwd = join(root, "project");
    mkdirSync(cwd);
    const project = await server.application.projects.inspect(cwd);
    const grant = await call("/session-access", "instance", {
      projectIds: [project.id], operations: ["create", "create.reconcile"],
    });
    expect(grant.status).toBe(201);
    const { token } = await grant.json();
    const { id: libraryID } = await (await call("/session-sidebar/library", token)).json();
    const id = "ordinary-" + randomUUID();
    const input = { id, projectId: project.id, location: "current", libraryID, permissionMode: "ask", workMode: "plan" };
    const reconcile = "/sessions/" + id + "/creation/reconcile";
    expect(await (await call(reconcile, token, input)).json()).toEqual({ status: "not_created" });
    expect((await call("/sessions", token, { ...input, cwd: root })).status).toBe(400);
    const elevated = { ...input, id: "ordinary-" + randomUUID(), permissionMode: "full_access" };
    expect((await call("/sessions", token, elevated)).status).toBe(201);
    expect(server.store.sessions.get(elevated.id)?.metadata.runtime).toMatchObject({ approvalMode: "full_access" });
    const results = await Promise.all([call("/sessions", token, input), call("/sessions", token, input)]);
    for (const response of results) {
      const body = await response.json();
      expect(response.status, JSON.stringify(body)).toBe(201);
      expect(body).toMatchObject({ status: "created", session: { id, cwd, model: "project-model" } });
      expect(server.store.sessions.get(id)?.metadata.runtime).toMatchObject({ approvalMode: "ask", workMode: "plan" });
    }
    expect(await (await call(reconcile, token, input)).json()).toMatchObject({ status: "created", session: { id, cwd } });
    expect((await call("/sessions", token, { ...input, location: "worktree" })).status).toBe(409);
  } finally {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("does not let a scoped approval impersonate Desktop or target another Run", async () => {
  const root = mkdtempSync(join(tmpdir(), "vykor-ordinary-approval-"));
  const server = new VykorHttpServer({ storePath: join(root, "sessions.db"), token: "instance", logger: () => {} });
  await server.listen();
  const call = (path: string, token: string, body: object) => server.app.request(path, {
    method: "POST", body: JSON.stringify(body),
    headers: { [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION), authorization: `Bearer ${token}` },
  });
  try {
    const project = await server.application.projects.inspect(root);
    const session = server.application.commands.createSession({ cwd: root, projectId: project.id, model: "test" });
    const run = server.store.runs.createRun({ sessionId: session.id });
    server.store.runs.updateRun(run.id, { status: "running" });
    const held = server.application.permissions.ask({ sessionId: session.id, runId: run.id, toolName: "Write" });
    const [request] = server.application.permissions.listRequests({ sessionId: session.id });
    const approval = await call("/session-access", "instance", { projectIds: [project.id], operations: ["permission.reply"] });
    expect(approval.status).toBe(201);
    const { token, id: grantId } = await approval.json();
    const path = `/permissions/${request!.id}/reply`;
    const body = { libraryID: server.store.libraryId, sessionID: session.id, runID: run.id, status: "approved", decision: "once" };
    expect((await call(path, token, { ...body, runID: "other" })).status).toBe(409);
    expect((await call(path, token, { ...body, clientId: "desktop-computer" })).status).toBe(400);
    const hostRun = server.store.runs.createRun({ sessionId: session.id, metadata: { hostPrivate: true } });
    server.store.runs.updateRun(hostRun.id, { status: "running" });
    const hostWait = new AbortController();
    const hostQuestion = server.application.permissions.ask({
      runId: hostRun.id, sessionId: session.id, toolName: "AskUser", signal: hostWait.signal,
    });
    const pendingQuestion = server.application.permissions.listRequests({ sessionId: session.id })
      .find(item => item.runId === hostRun.id)!;
    expect((await call(`/permissions/${pendingQuestion.id}/reply`, token, { ...body, runID: hostRun.id, answer: "yes" })).status).toBe(409);
    expect(server.application.permissions.getRequest(pendingQuestion.id)?.status).toBe("pending");
    hostWait.abort();
    await hostQuestion;
    const privateApproval = new AbortController();
    const configuration = server.application.permissions.ask({
      runId: run.id, sessionId: session.id, toolName: "McpConfigure", signal: privateApproval.signal,
    });
    const restricted = server.application.permissions.listRequests({ sessionId: session.id })
      .find(item => item.toolName === "McpConfigure")!;
    expect((await call(`/permissions/${restricted.id}/reply`, token, body)).status).toBe(403);
    privateApproval.abort();
    await configuration;
    const computerApproval = new AbortController();
    const computer = server.application.permissions.ask({
      runId: run.id, sessionId: session.id, toolName: "Computer",
      payload: { computerApproval: true }, signal: computerApproval.signal,
    });
    const protectedRequest = server.application.permissions.listRequests({ sessionId: session.id })
      .find(item => item.toolName === "Computer")!;
    expect((await call(`/permissions/${protectedRequest.id}/reply`, token, body)).status).toBe(403);
    expect((await call("/computer-host/connection/approval-reply", token, {
      requestId: protectedRequest.id, sessionId: session.id, status: "approved",
    })).status).toBe(403);
    computerApproval.abort();
    await computer;
    let reading!: () => void;
    let complete!: () => void;
    const entered = new Promise<void>(resolve => { reading = resolve; });
    const released = new Promise<void>(resolve => { complete = resolve; });
    const delayed = new Request("http://localhost" + path, {
      method: "POST", duplex: "half",
      headers: { [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION), authorization: `Bearer ${token}` },
      body: new ReadableStream({
        async pull(controller) {
          reading();
          await released;
          controller.enqueue(new TextEncoder().encode(JSON.stringify(body)));
          controller.close();
        },
      }, { highWaterMark: 0 }),
    } as RequestInit & { duplex: "half" });
    const waiting = server.app.fetch(delayed);
    await entered;
    const revoked = await server.app.request(`/session-access/${grantId}`, {
      method: "DELETE", headers: {
        [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION), authorization: "Bearer instance",
      },
    });
    complete();
    expect(revoked.status).toBe(204);
    expect((await waiting).status).toBe(401);
    expect(server.application.permissions.getRequest(request!.id)?.status).toBe("pending");
    const renewed = (await (await call("/session-access", "instance", {
      projectIds: [project.id], operations: ["permission.reply"],
    })).json()).token;
    expect((await call(path, renewed, body)).status).toBe(200);
    expect((await call(path, renewed, body)).status).toBe(200);
    expect((await call(path, renewed, { ...body, status: "denied" })).status).toBe(409);
    await held;
  } finally {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("accepts single-use Desktop replies for the original managed Run", async () => {
  const root = mkdtempSync(join(tmpdir(), "vykor-ordinary-computer-reply-"));
  const server = new VykorHttpServer({ storePath: join(root, "sessions.db"), token: "instance", logger: () => {} });
  const pending = new AbortController();
  const origin = "vykor-desktop://app";
  const call = (path: string, token: string, body: object, method = "POST", headers?: Record<string, string>) => server.app.request(path, {
    method, ...(method === "POST" && { body: JSON.stringify(body) }),
    headers: { [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION), authorization: `Bearer ${token}`,
      ...headers },
  });
  try {
    const { url } = await server.listen();
    const project = await server.application.projects.inspect(root);
    const session = server.application.commands.createSession({ cwd: root, projectId: project.id, model: "test" });
    const desktop = await openDesktopDocument(url, "instance", origin, [project.id]);
    const run = server.store.runs.createRun({ sessionId: session.id, metadata: { hostPrivate: true } });
    server.store.runs.updateRun(run.id, { status: "running" });
    const ask = (runId: string, toolName: string, payload?: Record<string, unknown>) => {
      const waiting = server.application.permissions.ask({
        sessionId: session.id, runId, toolName, payload, signal: pending.signal,
      });
      const request = server.application.permissions.listRequests({ sessionId: session.id, status: "pending" })
        .find(item => item.runId === runId && item.toolName === toolName)!;
      return { request, waiting };
    };
    const reply = (requestId: string, runID: string, extras?: object) => call(`/permissions/${requestId}/reply`, "instance", {
      libraryID: server.store.libraryId, sessionID: session.id, runID, status: "approved", decision: "once", ...extras,
    }, "POST", desktop.headers);
    const question = ask(run.id, "AskUser");
    const mcp = ask(run.id, "McpConfigure");
    const computer = ask(run.id, "Computer", { computerApproval: true });
    const oldWrite = ask(run.id, "Write");
    const appRun = server.store.runs.createRun({ sessionId: session.id, metadata: { pluginAppAction: {} } });
    server.store.runs.updateRun(appRun.id, { status: "running" });
    const app = ask(appRun.id, "AskUser");

    expect((await reply(computer.request.id, run.id)).status).toBe(403);
    expect((await reply(app.request.id, appRun.id, { answer: "yes" })).status).toBe(409);
    expect((await reply(question.request.id, appRun.id, { answer: "yes" })).status).toBe(409);
    expect((await reply(question.request.id, run.id, { answer: "yes", decision: "session" })).status).toBe(400);
    expect((await reply(question.request.id, run.id, { answer: "yes" })).status).toBe(200);
    expect((await reply(mcp.request.id, run.id)).status).toBe(200);
    await mcp.waiting;
    const appliedMcp = server.application.permissions.getRequest(mcp.request.id);
    expect((await reply(mcp.request.id, run.id)).status).toBe(200);
    expect((await reply(mcp.request.id, run.id, { status: "denied" })).status).toBe(409);
    expect(server.application.permissions.getRequest(mcp.request.id)).toEqual(appliedMcp);
    await question.waiting;
    expect(server.application.permissions.getRequest(question.request.id)?.payload.answer).toBe("yes");

    server.store.runs.updateRun(run.id, { status: "completed" });
    expect((await reply(oldWrite.request.id, run.id)).status).toBe(409);
    expect(server.application.permissions.getRequest(oldWrite.request.id)?.status).toBe("pending");
    const nextRun = server.store.runs.createRun({ sessionId: session.id, metadata: { hostPrivate: true } });
    server.store.runs.updateRun(nextRun.id, { status: "running" });
    const next = ask(nextRun.id, "Write");
    expect((await reply(next.request.id, nextRun.id, { status: "denied" })).status).toBe(200);
    await next.waiting;
    const browser = ask(nextRun.id, "BrowserDeveloper");
    expect((await reply(browser.request.id, nextRun.id)).status).toBe(200);
    await browser.waiting;
    const ordinaryRun = server.store.runs.createRun({ sessionId: session.id, metadata: { ordinarySessionPrompt: true } });
    server.store.runs.updateRun(ordinaryRun.id, { status: "running" });
    const unavailable = ask(ordinaryRun.id, "PluginInstall");
    expect((await reply(unavailable.request.id, ordinaryRun.id)).status).toBe(409);
    expect(server.application.permissions.getRequest(unavailable.request.id)?.status).toBe("pending");

    let appOpen = true;
    const appReply = server.application.permissions.ask({
      sessionId: session.id, runId: appRun.id, toolName: "Write", signal: pending.signal, isCurrent: () => appOpen,
    });
    const appRequest = server.application.permissions.listRequests({ sessionId: session.id, status: "pending" })
      .find(item => item.runId === appRun.id && item.toolName === "Write")!;
    appOpen = false;
    expect((await reply(appRequest.id, appRun.id)).status).toBe(409);
    appOpen = true;
    expect((await reply(appRequest.id, appRun.id)).status).toBe(200);
    await appReply;

    const child = server.store.sessions.create({ cwd: root, model: "test", parentId: session.id, projectId: project.id });
    const childRun = server.store.runs.createRun({ sessionId: child.id });
    server.store.runs.updateRun(childRun.id, { status: "running" });
    const childReply = server.application.permissions.ask({
      sessionId: child.id, runId: childRun.id, toolName: "Write", signal: pending.signal,
    });
    const childRequest = server.application.permissions.listRequests({ sessionId: session.id, status: "pending" })
      .find(item => item.payload.childRunId === childRun.id)!;
    expect((await reply(childRequest.id, nextRun.id)).status).toBe(409);
    expect((await reply(childRequest.id, childRun.id, { sessionID: child.id })).status).toBe(403);
    expect((await reply(childRequest.id, childRun.id)).status).toBe(200);
    await childReply;
    const beforeRevoke = ask(nextRun.id, "Shell");
    const reading = Promise.withResolvers<void>();
    const finishBody = Promise.withResolvers<void>();
    const body = {
      libraryID: server.store.libraryId, sessionID: session.id, runID: nextRun.id, status: "approved", decision: "once",
    };
    const unresolved = new Request("http://localhost/permissions/" + beforeRevoke.request.id + "/reply", {
      method: "POST", duplex: "half", headers: {
        [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION), authorization: "Bearer instance", ...desktop.headers,
      },
      body: new ReadableStream({
        async pull(controller) {
          reading.resolve();
          await finishBody.promise;
          controller.enqueue(new TextEncoder().encode(JSON.stringify(body)));
          controller.close();
        },
      }, { highWaterMark: 0 }),
    } as RequestInit & { duplex: "half" });
    const request = server.app.fetch(unresolved);
    try {
      await Promise.race([reading.promise, Promise.resolve(request).then(response => {
        throw new Error("Pending reply did not reach the daemon: " + response.status);
      })]);
      expect((await call(`/session-access/${desktop.id}`, "instance", {}, "DELETE")).status).toBe(204);
    } finally {
      finishBody.resolve();
    }
    expect((await request).status).toBe(401);
    expect(server.application.permissions.getRequest(beforeRevoke.request.id)?.status).toBe("pending");
  } finally {
    pending.abort();
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

const workspaceEnvironments = ["native", ...(process.env.VYKOR_TEST_WSL_WORKTREES === "1" ? ["wsl"] : [])] as const;
it.each(workspaceEnvironments)("recovers a real %s worktree after the session commit is interrupted", async environment => {
  const root = mkdtempSync(join(tmpdir(), "vykor-ordinary-git-"));
  const projectPath = join(root, "project");
  const outsideRoot = join(root, "workspaces");
  vi.stubEnv("VYKOR_CONFIG_DIR", join(root, "config"));
  mkdirSync(projectPath);
  const git = (...args: string[]) => execFileSync(environment === "wsl" ? "wsl.exe" : "git", [
    ...(environment === "wsl" ? ["--exec", "git", "-C", hostPathToWslPath(projectPath)] : ["-C", projectPath]),
    ...args,
  ], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const start = async () => {
    const server = new VykorHttpServer({ storePath: join(root, "sessions.db"), token: "instance",
      outsideProjectWorkspaceRoot: outsideRoot,
      getSettingsForCwd: async () => ({ model: "test", agentEnvironment: { kind: environment } }) as never, logger: () => {} });
    await server.listen();
    return server;
  };
  let server: VykorHttpServer | undefined;
  try {
    git("init");
    writeFileSync(join(projectPath, "fixture.txt"), "worktree fixture");
    git("add", "fixture.txt");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "fixture");
    server = await start();
    const project = await server.application.projects.inspect(projectPath);
    const call = (path: string, token: string, body: object, method = "POST") => server!.app.request(path, {
      method, ...(method !== "DELETE" ? { body: JSON.stringify(body) } : {}),
      headers: { [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION), authorization: `Bearer ${token}` },
    });
    const grant = async (extra = {}) => {
      const response = await call("/session-access", "instance", {
        projectIds: [project.id], operations: ["create", "create.reconcile"], ...extra,
      });
      expect(response.status).toBe(201);
      return await response.json();
    };
    const who = await grant({ includeUnassigned: true });
    const input = { id: "ordinary-" + randomUUID(), libraryID: server.store.libraryId, projectId: project.id, location: "worktree" };
    const outside = { id: "ordinary-" + randomUUID(), libraryID: input.libraryID };
    expect((await call("/sessions", who.token, outside)).status).toBe(403);
    const leave = vi.spyOn(server.application.commands, "createSession").mockImplementationOnce(() => {
      throw new Error("Fixture interrupted before SQLite commit");
    });
    expect((await call("/sessions", who.token, input)).status).toBe(409);
    expect(leave).toHaveBeenCalledOnce();
    const originalWorktrees = git("worktree", "list", "--porcelain");
    expect(originalWorktrees).toContain(input.id);
    await server.close();
    server = await start();
    const renewed = await grant({ allowManagedOutsideProject: true });
    const resume = `/sessions/${input.id}/creation/reconcile`;
    expect(await (await call(resume, renewed.token, input)).json()).toEqual({ status: "preparing" });
    const attempts = await Promise.all([call("/sessions", renewed.token, input), call("/sessions", renewed.token, input)]);
    for (const attempt of attempts) {
      const created = await attempt.json();
      expect(attempt.status, JSON.stringify(created)).toBe(201);
      expect(readFileSync(join(created.session.cwd, "fixture.txt"), "utf8")).toBe("worktree fixture");
    }
    expect(git("worktree", "list", "--porcelain")).toBe(originalWorktrees);
    const outsideCreated = await call("/sessions", renewed.token, outside);
    expect(outsideCreated.status).toBe(201);
    expect(await outsideCreated.json()).toMatchObject({ session: { cwd: join(outsideRoot, outside.id) } });
    await call(`/session-access/${renewed.id}`, "instance", {}, "DELETE");
    expect((await call(resume, renewed.token, input)).status).toBe(401);
  } finally {
    await server?.close();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
}, 20000);

it("rechecks revocation after awaiting workspace settings and before allocating a directory", async () => {
  const root = mkdtempSync(join(tmpdir(), "vykor-ordinary-revoke-"));
  const outsideRoot = join(root, "workspaces");
  let settingsEntered!: () => void;
  let releaseSettings!: () => void;
  const entered = new Promise<void>(resolve => { settingsEntered = resolve; });
  const released = new Promise<void>(resolve => { releaseSettings = resolve; });
  const server = new VykorHttpServer({ storePath: join(root, "sessions.db"), token: "instance",
    outsideProjectWorkspaceRoot: outsideRoot, logger: () => {},
    getSettingsForCwd: async () => {
      settingsEntered();
      await released;
      return { model: "test" } as never;
    },
  });
  await server.listen();
  const call = (path: string, token: string, method: string, body?: object) => server.app.request(path, {
    method, ...(body ? { body: JSON.stringify(body) } : {}),
    headers: { [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION), authorization: `Bearer ${token}` },
  });
  try {
    const grant = async () => (await (await call("/session-access", "instance", "POST", {
      projectIds: [], allowManagedOutsideProject: true, operations: ["create", "create.reconcile"],
    })).json());
    const first = await grant();
    const input = { id: "ordinary-" + randomUUID(), libraryID: server.store.libraryId };
    const pending = call("/sessions", first.token, "POST", input);
    await entered;
    await call(`/session-access/${first.id}`, "instance", "DELETE");
    releaseSettings();
    expect((await pending).status).toBe(401);
    const next = await grant();
    const proof = await call(`/sessions/${input.id}/creation/reconcile`, next.token, "POST", input);
    expect(await proof.json()).toEqual({ status: "not_created" });
    expect(() => readFileSync(join(outsideRoot, input.id))).toThrow(expect.objectContaining({ code: "ENOENT" }));
  } finally {
    releaseSettings();
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
});
