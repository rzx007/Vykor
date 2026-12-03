import type { SessionBucket, SessionRunRecord } from "../types/index.js";
import { selectVisibleSessionMessagesWithParts, type SessionMessageWithParts } from "./selectors.js";
import { syncEvents, type SyncEventsClient } from "./sync.js";

export interface WaitForRunOptions {
  sessionId: string;
  runId: string;
  signal?: AbortSignal;
}

export interface RunResult {
  run: SessionRunRecord;
  messages: SessionMessageWithParts[];
}

export function selectTerminalRunResult(bucket: SessionBucket | undefined, runId: string): RunResult | undefined {
  if (!bucket || !Object.hasOwn(bucket.runs, runId)) return;
  const run = bucket.runs[runId];
  if (!run || run.status === "pending" || run.status === "running") return;
  return {
    run,
    messages: selectVisibleSessionMessagesWithParts(bucket).filter(item => item.message.runId === runId),
  };
}

/** Wait for this Run's durable terminal state using the shared snapshot/recovery algorithm. */
export async function waitForRun(client: SyncEventsClient, options: WaitForRunOptions): Promise<RunResult> {
  options.signal?.throwIfAborted();
  for await (const update of syncEvents(client, { sessionId: options.sessionId, signal: options.signal })) {
    options.signal?.throwIfAborted();
    const result = selectTerminalRunResult(update.state.buckets[options.sessionId], options.runId);
    if (result) return result;
  }
  options.signal?.throwIfAborted();
  throw new Error(`Run ${options.runId} observation ended before a terminal state was available`);
}
