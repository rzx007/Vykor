import { createServer } from "node:http";
import { mkdir, writeFile, appendFile } from "node:fs/promises";
import { dirname } from "node:path";

const [file, version = "1.2.3", protocol, delay = "0"] = process.argv.slice(2);
if (!protocol) throw new Error("Fixture protocol argument is required");
const token = "fixture-secret";
if (process.env.FIXTURE_LOG) console.error("startup diagnostic");
if (process.env.START_RECORD) await appendFile(process.env.START_RECORD, "start\n");
if (process.env.START_PIDS) await appendFile(process.env.START_PIDS, `${process.pid}\n`);
if (process.env.ROOT_RECORD) await writeFile(process.env.ROOT_RECORD, JSON.stringify({ root: process.env.VYKOR_CONFIG_DIR, data: process.env.VYKOR_DATA_DIR, home: process.env.HOME, userProfile: process.env.USERPROFILE }));
await new Promise(resolve => setTimeout(resolve, Number(delay)));
const server = createServer(async (req, res) => {
  if (req.url === process.env.FIXTURE_PROBE_DELAY_PATH)
    await new Promise(resolve => setTimeout(resolve, Number(process.env.FIXTURE_PROBE_DELAY_MS)));
  res.setHeader("content-type", "application/json");
  if (req.url === "/health") return res.end(JSON.stringify({ ok: true, version, ...(process.env.FIXTURE_DRAINING ? { ready: false, restartPrepared: true } : {}) }));
  if (req.url === "/capabilities") return res.end(JSON.stringify({ serverVersion: version, protocol: { version: Number(protocol) }, features: {} }));
  if (req.headers.authorization !== `Bearer ${token}`) {
    res.statusCode = 401;
    return res.end('{}');
  }
  if (req.headers["x-vykor-protocol-version"] !== protocol) {
    res.statusCode = 426;
    return res.end('{}');
  }
  if (req.url === "/schedules/status") return res.end(JSON.stringify({
    running: true, tasks: 0, active: 0, paused: 0, executing: 0, unread: 0,
  }));
  if (req.url === "/schedules/tasks?status=active") return res.end(JSON.stringify({ tasks: [] }));
  if (req.url === "/schedules/runs?unread=false&limit=20") return res.end(JSON.stringify({ runs: [] }));
  if (req.url === "/settings") return res.end(JSON.stringify({ settings: { showReasoning: true } }));
  if (req.url === "/attachments/storage") return res.end(JSON.stringify({
    summary: { assets: { importing: 0, ready: 0, failed: 0, deleted: 0 }, uniqueBlobs: 0,
      physicalBytes: 0, logicalBytes: 0, deduplicatedBytes: 0, activeLeases: 0, expiredLeases: 0, reclaimableBytes: 0 },
    issues: [],
  }));
  if (req.url === "/maintenance/storage/health") return res.end(JSON.stringify({ writable: true, availableBytes: 1024, logsDirectory: "/logs" }));
  if (req.url === "/memory?cwd=%2Fworkspace") return res.end(JSON.stringify({ directory: "/memory", entries: [] }));
  if (req.url === "/projects") return res.end(JSON.stringify({
    projects: [{ id: "project", name: "Workspace", path: "/workspace", available: true }],
  }));
  return res.end(JSON.stringify({ sessions: [] }));
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
await mkdir(dirname(file), { recursive: true });
await writeFile(file, JSON.stringify({
  url: `http://127.0.0.1:${server.address().port}`, pid: Number(process.env.FIXTURE_REPORTED_PID) || process.pid,
  token, version, startedAt: Date.now(), storePath: "fixture.db",
}));
if (process.connected) process.once("message", request => process.send?.({ pid: process.pid, request }));
process.on("SIGTERM", () => server.close(() => process.exit(0)));
