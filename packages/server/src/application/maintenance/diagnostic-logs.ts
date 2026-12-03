import { open, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { DiagnosticLog } from "@vykor/domain-contracts/maintenance";

/** Export only explicit operational fields; arbitrary log/error payloads never cross this boundary. */
export function redactDiagnosticLog(value: unknown): DiagnosticLog | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const input = value as Record<string, unknown>
  const safe = (value: unknown) =>
    typeof value === "string" && /^[\w.:@-]{1,180}$/.test(value) ? value : undefined
  const event = safe(input.event)
  if (!event) return null
  const time =
    typeof input.time === "number"
      ? input.time
      : typeof input.timestamp === "number"
        ? input.timestamp
        : Date.parse(String(input.timestamp ?? ""))
  return {
    time: Number.isFinite(time) ? time : 0,
    level: safe(input.level) ?? "unknown",
    module: safe(input.module) ?? event.split(".")[0]!,
    event,
    ...(safe(input.runId) ? { runId: safe(input.runId) } : {}),
    ...(safe(input.sessionId) ? { sessionId: safe(input.sessionId) } : {}),
    ...(safe(input.traceId) ? { traceId: safe(input.traceId) } : {}),
    ...(safe(input.status)
      ? { status: safe(input.status) }
      : Number.isInteger(input.status) && Number(input.status) >= 100 && Number(input.status) <= 599
        ? { status: String(input.status) }
        : {}),
    ...(safe(input.requestId) ? { requestId: safe(input.requestId) } : {}),
    ...(safe(input.toolName) ? { toolName: safe(input.toolName) } : {}),
    ...(safe(input.method) ? { method: safe(input.method) } : {}),
    ...(typeof input.durationMs === "number" && Number.isFinite(input.durationMs)
      ? { durationMs: input.durationMs }
      : {}),
  }
}

export async function readDiagnosticLogs(
  directory: string,
  recent: unknown[],
  signal?: AbortSignal,
): Promise<DiagnosticLog[]> {
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  const logs = recent.map(redactDiagnosticLog).filter((log): log is DiagnosticLog => log !== null);
  for (const entry of entries.filter((file) => file.isFile() && /\.(jsonl|log|ndjson)$/.test(file.name)).slice(-10)) {
    signal?.throwIfAborted();
    const handle = await open(join(directory, entry.name), "r").catch(() => null);
    if (!handle) continue;
    try {
      const { size } = await handle.stat();
      const length = Math.min(size, 2 * 1024 * 1024);
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, size - length);
      for (const line of buffer.toString("utf8", 0, bytesRead).split(/\r?\n/).slice(-1000)) {
        try {
          const log = redactDiagnosticLog(JSON.parse(line));
          if (log) logs.push(log);
        } catch {
          // Only structured, allowlisted fields belong in the report.
        }
      }
    } catch {
      // A rotated or unreadable file does not hide the remaining logs.
    } finally {
      await handle.close();
    }
  }
  signal?.throwIfAborted();
  return logs.sort((a, b) => b.time - a.time).slice(0, 1000);
}
