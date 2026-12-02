import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getLogsDir } from "@vykor/host-config";
import { CURRENT_PROTOCOL_VERSION, DESKTOP_SESSION_ORIGIN, PROTOCOL_VERSION_HEADER } from "@vykor/protocol";
import { expect, it, vi } from "vitest";
import { VykorHttpServer } from "../server.js";
import { openDesktopDocument } from "./desktop-document-fixture.js";
import { readDiagnosticLogs } from "../../application/maintenance/diagnostic-logs.js";

vi.mock("../../application/maintenance/diagnostic-logs.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../application/maintenance/diagnostic-logs.js")>();
  return { ...actual, readDiagnosticLogs: vi.fn(actual.readDiagnosticLogs) };
});

it("serves only the current trusted desktop document with a redacted daemon diagnostics report", async () => {
  const directory = mkdtempSync(join(tmpdir(), "vykor-diagnostic-document-"));
  vi.stubEnv("VYKOR_DATA_DIR", join(directory, "data"));
  vi.stubEnv("VYKOR_CONFIG_DIR", join(directory, "config"));
  const logs = getLogsDir();
  mkdirSync(logs, { recursive: true });
  writeFileSync(join(logs, "daemon.jsonl"), [
    JSON.stringify({
      timestamp: "2026-10-01T10:00:00Z", level: "error", event: "session.run.failed",
      runId: "run-1", requestId: "request-1", toolName: "fixture-tool", method: "POST",
      message: "private prompt", path: "D:/private/source", apiKey: "secret",
    }),
    JSON.stringify({ event: "D:/secret/path" }),
    "plain private line",
  ].join("\n"));
  const server = new VykorHttpServer({ storePath: join(directory, "sessions.db"), token: "instance", logger: () => {} });
  try {
    const { url } = await server.listen();
    const project = await server.application.projects.inspect(directory);
    const native = {
      authorization: "Bearer instance",
      [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION),
    };
    const whole = await openDesktopDocument(url, "instance", DESKTOP_SESSION_ORIGIN);
    const restricted = await openDesktopDocument(url, "instance", DESKTOP_SESSION_ORIGIN, [project.id]);
    try {
      const request = (path: string, headers = whole.headers) => fetch(url + path, { headers: { ...native, ...headers } });
      expect((await request("/maintenance/logs", restricted.headers)).status).toBe(403);
      expect((await request("/debug/runtime", restricted.headers)).status).toBe(403);
      expect((await request("/maintenance/readiness")).status).toBe(200);
      expect(await (await request("/maintenance/storage/health")).json()).not.toHaveProperty("logsDirectory");
      expect(Object.keys(await (await request("/debug/runtime")).json()).sort()).toEqual(["coordinator", "permissions"]);

      const basic = await (await request("/maintenance/logs")).text();
      expect(basic).toContain("session.run.failed");
      expect(basic).not.toMatch(/private|secret|fixture-tool|request-1/);
      const enabled = await fetch(url + "/maintenance/diagnostics/details", {
        method: "POST", headers: { ...native, ...whole.headers, "content-type": "application/json" },
        body: JSON.stringify({ minutes: 15 }),
      });
      expect(enabled.status).toBe(200);
      const detailed = await (await request("/maintenance/logs")).text();
      expect(detailed).toContain("fixture-tool");
      expect(detailed).not.toMatch(/private|secret/);

      let release!: () => void;
      const delayed = new Promise<void>(resolve => { release = resolve; });
      let enter!: (signal: AbortSignal | undefined) => void;
      const entered = new Promise<AbortSignal | undefined>(resolve => { enter = resolve; });
      vi.mocked(readDiagnosticLogs).mockImplementationOnce(async (_directory, _recent, signal) => {
        enter(signal);
        await delayed;
        return [{ time: 1, event: "delayed.log", level: "info", module: "daemon" }];
      });
      const pending = request("/maintenance/logs");
      try {
        const lifetime = await entered;
        await whole.close();
        await expect.poll(() => lifetime?.aborted).toBe(true);
      } finally {
        release();
      }
      const response = await pending;
      expect(response.status).toBe(401);
      expect(await response.text()).not.toContain("delayed.log");
    } finally {
      await restricted.close();
      await whole.close().catch(() => undefined);
    }
  } finally {
    await server.close();
    vi.unstubAllEnvs();
    rmSync(directory, { recursive: true, force: true });
  }
});
