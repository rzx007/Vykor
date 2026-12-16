import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { ApplicationEventService } from "../application-event-service.ts";

assert.equal(typeof global.gc, "function", "Run with --expose-gc");
let seq = 0;
const events = new ApplicationEventService({ latestEventSeq: () => seq, listEvents: () => [] });
const reader = events.subscribeState({ sessionId: "s" }).stream[Symbol.asyncIterator]();
function publish() {
  const event = {
    id: String(++seq), seq, sessionId: "s", type: "session.message.part.delta", schemaVersion: 1,
    payload: { delta: "z".repeat(50) + seq }, createdAt: seq,
  };
  events.broadcastEvent(event, "transient");
  return event;
}
async function sample() {
  await setImmediate();
  global.gc();
  console.info(seq, "events", (process.memoryUsage().heapUsed / 2 ** 20).toFixed(2), "MiB heap");
}

try {
  for (let i = 0; i < 1024; i++) publish();
  assert.equal((await reader.next()).value.seq, 1);
  await sample();
  // 该事件在读者暂停后才创建，淘汰后不应再被当前页或窗口持有。
  const victim = new WeakRef(publish());
  for (let batch = 0; batch < 3; batch++) {
    for (let i = 0; i < 60_000; i++) publish();
    await sample();
  }
  assert.equal(victim.deref(), undefined, "Paused reader retained an evicted event");
  assert.equal((await reader.next()).value.kind, "resync_required");
} finally {
  await reader.return();
  events.close();
}
