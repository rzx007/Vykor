import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VykorClient } from "@rzx/client";
import { DESKTOP_SESSION_ORIGIN } from "@vykor/protocol";
import { expect, it } from "vitest";
import { VykorHttpServer } from "../../../packages/server/src/http/server.js";
import { openDesktopDocument } from "../../../packages/server/src/http/__test__/desktop-document-fixture.js";

async function connectDesktopTerminal(baseUrl: string, token: string, projectIds?: string[]) {
  const document = await openDesktopDocument(baseUrl, token, DESKTOP_SESSION_ORIGIN, projectIds);
  const { terminal } = new VykorClient({ baseUrl, token, fetch: (url, options) => {
    const headers = new Headers(options?.headers);
    for (const [name, value] of Object.entries(document.headers)) headers.set(name, value);
    return fetch(url, { ...options, headers });
  } });
  return { document, terminal };
}

it("runs a terminal in the daemon workspace and streams its real output to the SDK", async () => {
  const root = mkdtempSync(join(tmpdir(), "vykor-terminal-platform-"));
  const token = "terminal-platform-fixture";
  const server = new VykorHttpServer({ storePath: join(root, "sessions.db"), token, logger: () => {} });
  const stream = new AbortController();
  let connected: Awaited<ReturnType<typeof connectDesktopTerminal>> | undefined;
  try {
    const { url: baseUrl } = await server.listen();
    const cwd = join(root, "daemon", "workspace");
    const otherCwd = join(root, "desktop", "workspace");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(otherCwd, { recursive: true });
    const session = server.store.sessions.create({ id: "terminal-session", cwd, model: "fixture" });
    const isWindows = process.platform === "win32";
    const input = {
      scope: { kind: "session", sessionId: session.id }, runtime: "local", cols: 80, rows: 24,
      shell: isWindows ? process.env.ComSpec ?? "cmd.exe" : "/bin/sh",
      env: { VYKOR_TERMINAL_FIXTURE: "terminal-platform-output" },
    } as const;
    const management = new VykorClient({ baseUrl, token }).terminal;
    connected = await connectDesktopTerminal(baseUrl, token);
    const { terminal, document } = connected;
    await expect(new VykorClient({ baseUrl }).terminal.list()).rejects.toMatchObject({ status: 401 });
    await expect(management.create({ ...input, cwd: otherCwd })).rejects.toMatchObject({ status: 400 });
    await expect(terminal.create(input)).rejects.toMatchObject({ status: 403 });
    const created = await management.create(input);
    expect(created).toMatchObject({ cwd, sessionId: session.id, status: "running" });
    await expect(terminal.list({ sessionId: session.id })).resolves.toMatchObject([{ id: created.id }]);

    const { promise: streamConnected, resolve: confirmStream } = Promise.withResolvers<void>();
    const eventOutput = async () => {
      let output = "";
      for await (const event of terminal.subscribeEvents({
        signal: AbortSignal.any([stream.signal, AbortSignal.timeout(8000)]), onConnected: confirmStream,
      })) {
        if (event.type !== "data" || event.terminalId !== created.id) continue;
        output += event.data;
        if (output.includes(input.env.VYKOR_TERMINAL_FIXTURE)) return output;
      }
      throw new Error("Terminal stream ended before reading the fixture output");
    };
    const output = eventOutput();
    await Promise.race([streamConnected, output]);
    const data = isWindows ? "echo %VYKOR_TERMINAL_FIXTURE%\r" : "printf '%s\\n' \"$VYKOR_TERMINAL_FIXTURE\"\r";
    const [, streamed] = await Promise.all([terminal.write({ terminalId: created.id, data }), output]);
    expect(streamed).toContain(input.env.VYKOR_TERMINAL_FIXTURE);
    const snapshot = await terminal.read({ terminalId: created.id });
    expect(snapshot.data).toContain(input.env.VYKOR_TERMINAL_FIXTURE);
    expect((await terminal.read({ terminalId: created.id, after: snapshot.sequence })).data).not.toContain(input.env.VYKOR_TERMINAL_FIXTURE);
    await terminal.resize({ terminalId: created.id, cols: 96, rows: 32 });
    await expect(terminal.get({ terminalId: created.id })).resolves.toMatchObject({ cols: 96, rows: 32 });
    await terminal.close({ terminalId: created.id });
    await expect.poll(async () => (await terminal.get({ terminalId: created.id })).status, { timeout: 5000 }).toBe("killed");

    const replacement = await connectDesktopTerminal(baseUrl, token);
    try {
      const { promise: reconnecting, resolve: confirmReconnect } = Promise.withResolvers<void>();
      const events = terminal.subscribeEvents({ signal: AbortSignal.any([stream.signal, AbortSignal.timeout(8000)]), onConnected: confirmReconnect });
      const denied = expect((async () => { for await (const _event of events) { /* wait for revocation */ } })())
        .rejects.toMatchObject({ status: 401 });
      await reconnecting;
      await document.close();
      await denied;
      await expect(replacement.terminal.get({ terminalId: created.id })).resolves.toMatchObject({ status: "killed" });
    } finally {
      await replacement.document.close();
    }
  } finally {
    stream.abort();
    await connected?.document.close();
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 20000);

it("filters fixed-project terminal reads, writes and event streaming to actual terminal owners", async () => {
  const root = mkdtempSync(join(tmpdir(), "vykor-terminal-project-"));
  const token = "terminal-project-fixture";
  const server = new VykorHttpServer({ storePath: join(root, "sessions.db"), token, logger: () => {} });
  const stream = new AbortController();
  let connected: Awaited<ReturnType<typeof connectDesktopTerminal>> | undefined;
  try {
    const { url: baseUrl } = await server.listen();
    const cwd = join(root, "admitted");
    const otherCwd = join(root, "foreign");
    mkdirSync(cwd);
    mkdirSync(otherCwd);
    const owned = await server.application.projects.inspect(cwd);
    const foreign = await server.application.projects.inspect(otherCwd);
    const userSession = server.store.sessions.create({ cwd, projectId: owned.id, model: "fixture" });
    const foreignSession = server.store.sessions.create({ cwd: otherCwd, projectId: foreign.id, model: "fixture" });
    const management = new VykorClient({ baseUrl, token }).terminal;
    connected = await connectDesktopTerminal(baseUrl, token, [owned.id]);
    const { terminal } = connected;
    const options = {
      runtime: "local", cols: 80, rows: 24,
      shell: process.platform === "win32" ? process.env.ComSpec ?? "cmd.exe" : "/bin/sh",
    } as const;
    const ownSessionTerminal = await management.create({ ...options, scope: { kind: "session", sessionId: userSession.id } });
    const ownProjectTerminal = await management.create({ ...options, scope: { kind: "project", projectId: owned.id } });
    const otherSessionTerminal = await management.create({ ...options, scope: { kind: "session", sessionId: foreignSession.id } });
    const otherProjectTerminal = await management.create({ ...options, scope: { kind: "project", projectId: foreign.id } });
    const visible = new Set([ownSessionTerminal.id, ownProjectTerminal.id]);
    expect(new Set((await terminal.list()).map(({ id }) => id))).toEqual(visible);
    expect(await terminal.list({ projectId: foreign.id })).toEqual([]);
    expect((await management.list()).map(({ id }) => id)).toContain(otherProjectTerminal.id);
    await expect(terminal.get({ terminalId: ownProjectTerminal.id })).resolves.toMatchObject({ id: ownProjectTerminal.id });
    for (const { id: terminalId } of [otherSessionTerminal, otherProjectTerminal]) {
      await expect(terminal.get({ terminalId })).rejects.toMatchObject({ status: 404 });
      await expect(terminal.read({ terminalId })).rejects.toMatchObject({ status: 404 });
      await expect(terminal.write({ terminalId, data: "echo incorrectly-admitted\r" })).rejects.toMatchObject({ status: 404 });
      await expect(terminal.resize({ terminalId, cols: 96, rows: 32 })).rejects.toMatchObject({ status: 404 });
      await expect(terminal.close({ terminalId })).rejects.toMatchObject({ status: 404 });
      await expect(management.get({ terminalId })).resolves.toMatchObject({ status: "running", cols: 80, rows: 24 });
    }
    const { promise: streamConnected, resolve: confirmStream } = Promise.withResolvers<void>();
    const output = (async () => {
      const seen = new Set<string>();
      let text = "";
      for await (const event of terminal.subscribeEvents({
        signal: AbortSignal.any([stream.signal, AbortSignal.timeout(8000)]), onConnected: confirmStream,
      })) {
        seen.add(event.terminalId);
        if (event.type === "data" && event.terminalId === ownSessionTerminal.id) {
          text += event.data;
          if (text.includes("admitted-pty-output")) return seen;
        }
      }
      throw new Error("Terminal stream ended before reading admitted output");
    })();
    await Promise.race([streamConnected, output]);
    await management.write({ terminalId: otherSessionTerminal.id, data: "echo foreign-pty-output\r" });
    await expect.poll(async () => (await management.read({ terminalId: otherSessionTerminal.id })).data)
      .toContain("foreign-pty-output");
    await terminal.write({ terminalId: ownSessionTerminal.id, data: "echo admitted-pty-output\r" });
    expect([...(await output)].every(id => visible.has(id))).toBe(true);
    await terminal.resize({ terminalId: ownSessionTerminal.id, cols: 96, rows: 32 });
    await expect(terminal.get({ terminalId: ownSessionTerminal.id })).resolves.toMatchObject({ cols: 96, rows: 32 });
    await terminal.close({ terminalId: ownSessionTerminal.id });
  } finally {
    stream.abort();
    await connected?.document.close();
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 20000);
