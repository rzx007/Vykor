import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { get, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { serve } from "@hono/node-server";
import { SessionStore } from "@vykor/services";
import { expect, it } from "vitest";
import { ApplicationEventService } from "../../application/events/application-event-service.js";
import { HttpEventHub } from "../routes/events.js";

// 首次 next() 才启动逐行读取。暂停期间保留原 TCP 连接，不在客户端缓存整条流。
async function* readEvents(response: IncomingMessage) {
  let id: number | undefined;
  for await (const line of createInterface({ input: response })) {
    if (line.startsWith("id: ")) id = Number(line.slice(4));
    if (line.startsWith("data: ")) {
      const { seq } = JSON.parse(line.slice(6));
      assert.equal(id, seq);
      yield seq as number;
      id = undefined;
    }
  }
}

async function connect(url: string, cursor: number, sent: number[]) {
  const [response] = await once(get(url, { agent: false }), "response") as [IncomingMessage];
  expect(response.statusCode).toBe(200);
  response.pause();
  const stream = readEvents(response);
  const latency: number[] = [];
  return {
    response, latency,
    async catchUp() {
      while (latency.length < sent.length) {
        const next = await stream.next();
        assert.equal(next.value, cursor + latency.length + 1);
        latency.push(performance.now() - sent[latency.length]!);
      }
    },
  };
}

function percentiles(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (p: number) => Number(sorted[Math.ceil(p * sorted.length) - 1]!.toFixed(2));
  return { p95: at(0.95), p99: at(0.99) };
}

it("keeps both TCP streams ordered when a paused reader falls over 1024 durable events behind", async ({ onTestFinished }) => {
  const requested = Number(process.env.VYKOR_EVENT_COUNT ?? 3072);
  assert.ok(Number.isSafeInteger(requested) && requested >= 3072, "VYKOR_EVENT_COUNT must be an integer >= 3072");
  const directory = mkdtempSync(join(tmpdir(), "vykor-tcp-catchup-"));
  const store = new SessionStore({ path: join(directory, "sessions.db") });
  const reads = { pages: 0, rows: 0 };
  const events = new ApplicationEventService({
    latestEventSeq: () => store.conversations.latestEventSeq(),
    listEvents(options) {
      const page = store.conversations.listEvents(options);
      reads.pages++;
      reads.rows += page.length;
      return page;
    },
  });
  const hub = new HttpEventHub(events);
  const server = serve({ fetch: hub.createRoutes().fetch, hostname: "127.0.0.1", port: 0 });
  onTestFinished(async () => {
    hub.closeClients();
    events.close();
    if ("closeAllConnections" in server) server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });

  await once(server, "listening");
  const session = store.sessions.create({ id: "s", cwd: directory, model: "test" });
  const cursor = events.checkpoint();
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/stream?sessionId=s&cursor=${cursor}`;
  const sent: number[] = [];
  const slow = await connect(url, cursor, sent);
  const fast = await connect(url, cursor, sent);
  expect(events.subscriberCount).toBe(2);
  const payload = { session: { ...session, title: "x".repeat(4096) } };
  const start = performance.now();
  const cpuStart = process.cpuUsage();
  const rssStart = process.memoryUsage.rss();
  let peakRss = rssStart;
  let previous = cursor;
  function publish() {
    const event = store.conversations.appendEvent({ type: "session.updated", sessionId: session.id, payload });
    sent.push(performance.now());
    events.broadcastSince(previous);
    previous = event.seq;
  }

  // 每批先等快端全部收齐，防止同步写入占满事件循环而同时阻塞两个读者。
  let count = requested;
  while (sent.length < count) {
    const end = Math.min(count, sent.length + 64);
    while (sent.length < end) publish();
    await fast.catchUp();
    peakRss = Math.max(peakRss, process.memoryUsage.rss());
    // 快端已收齐，两个读者合计还没读到的行都属于慢端。TCP 缓冲较大时追加有限批次。
    if (sent.length === count && 2 * count - reads.rows < 1536 && count < requested + 4096) count += 512;
  }
  const paused = { ...reads };
  const cpu = process.cpuUsage(cpuStart);
  console.info("TCP SSE (slow reader paused)", {
    count, reads: paused, elapsedMs: Math.round(performance.now() - start), fastMs: percentiles(fast.latency),
    cpuMs: Math.round((cpu.user + cpu.system) / 1000),
    rssMiB: { start: Math.round(rssStart / 2 ** 20), sampledPeak: Math.round(peakRss / 2 ** 20) },
  });
  expect(hub.clientCount).toBe(2);
  const resumed = performance.now();
  const resumeCpu = process.cpuUsage();
  await slow.catchUp();
  const catchUpCpu = process.cpuUsage(resumeCpu);
  console.info("TCP SSE (catch-up)", {
    reads: { pages: reads.pages - paused.pages, rows: reads.rows - paused.rows },
    elapsedMs: Math.round(performance.now() - resumed), slowIncludingPauseMs: percentiles(slow.latency),
    cpuMs: Math.round((catchUpCpu.user + catchUpCpu.system) / 1000), rssMiB: Math.round(process.memoryUsage.rss() / 2 ** 20),
  });
  // 确认积压确实超过旧上限，排除操作系统缓冲已全部接收的情况。
  expect(reads.rows - paused.rows).toBeGreaterThan(1024);
  publish();
  await Promise.all([fast.catchUp(), slow.catchUp()]);
  fast.response.destroy();
  slow.response.destroy();
  await expect.poll(() => [hub.clientCount, events.subscriberCount], { timeout: 5_000 }).toEqual([0, 0]);
}, 60_000);
