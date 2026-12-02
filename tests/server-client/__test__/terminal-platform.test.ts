import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VykorClient } from "@rzx/client";
import { expect, it } from "vitest";
import { VykorHttpServer } from "../../../packages/server/src/http/server.js";

it("runs a terminal in the daemon workspace and streams its real output to the SDK", async () => {
  const root = mkdtempSync(join(tmpdir(), "vykor-terminal-platform-"));
  const token = "terminal-platform-fixture";
  const server = new VykorHttpServer({ storePath: join(root, "sessions.db"), token, logger: () => {} });
  const stream = new AbortController();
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
    let confirmStream!: () => void;
    const streamConnected = new Promise<void>(resolve => { confirmStream = resolve; });
    const { terminal } = new VykorClient({ baseUrl, token, fetch: async (url, options) => {
      const response = await fetch(url, options);
      if (response.ok && new URL(String(url)).pathname === "/terminals/stream") confirmStream();
      return response;
    } });
    await expect(new VykorClient({ baseUrl }).terminal.list()).rejects.toMatchObject({ status: 401 });
    await expect(terminal.create({ ...input, cwd: otherCwd })).rejects.toMatchObject({ status: 400 });
    const created = await terminal.create(input);
    expect(created).toMatchObject({ cwd, sessionId: session.id, status: "running" });
    await expect(terminal.list({ sessionId: session.id })).resolves.toMatchObject([{ id: created.id }]);

    const eventOutput = async () => {
      let output = "";
      for await (const event of terminal.subscribeEvents({ signal: AbortSignal.any([stream.signal, AbortSignal.timeout(8000)]) })) {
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
    await terminal.close({ terminalId: created.id });
    await expect.poll(async () => (await terminal.get({ terminalId: created.id })).status, { timeout: 5000 }).toBe("killed");
  } finally {
    stream.abort();
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 20000);
