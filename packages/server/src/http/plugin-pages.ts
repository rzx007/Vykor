import { randomUUID } from "node:crypto";
import { fault } from "@vykor/plugins";
import { Hono, type Context } from "hono";
import { stream } from "hono/streaming";
import { z } from "zod";
import type { DaemonPluginKernel } from "../application/plugin-kernel/catalog.js";
import { aiRequest } from "../application/plugin-ai/policy.js";

function completion() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

const document = z.object({
  window: z.string().uuid(), pluginId: z.string(), targetId: z.string(), packageDigest: z.string(), alias: z.string(),
}).strict();
const reply = z.object({ requestId: z.string().uuid(), result: z.unknown(), failed: z.boolean() }).strict();
const selection = z.object({
  window: z.string().uuid().optional(),
  pluginId: z.string(), packageDigest: z.string(), targetId: z.string(), id: z.string(),
  sessionId: z.string().min(1), messageId: z.string().min(1),
}).strict();
const call = z.object({ message: z.string().uuid(), method: z.string(), input: z.unknown() }).strict();
type LivePage = { message: string; signal: AbortSignal; close(): void; call(method: string, input: unknown, signal?: AbortSignal): Promise<unknown> };

function pageStream(c: Context, page: LivePage, frame: object, lifetime: AbortSignal, live: Map<string, LivePage>) {
  return stream(c, async sink => {
    const done = completion();
    const retire = () => done.resolve();
    live.set(page.message, page);
    sink.onAbort(retire);
    lifetime.addEventListener("abort", retire, { once: true });
    page.signal.addEventListener("abort", retire, { once: true });
    try {
      if (page.signal.aborted || lifetime.aborted || sink.aborted) return;
      await sink.writeln(JSON.stringify(frame));
      await done.promise;
    } finally {
      lifetime.removeEventListener("abort", retire);
      page.signal.removeEventListener("abort", retire);
      live.delete(page.message);
      page.close();
    }
  });
}

/** Mounted exclusively behind loopback + host-token auth. The stream owns the activation. */
export function pluginPageRoutes(kernel: DaemonPluginKernel, lifetime: AbortSignal) {
  const routes = new Hono();
  const live = new Map<string, LivePage>();
  const waiting = new Map<string, (response: z.infer<typeof reply>) => void>();
  routes.post("/ai", async c => {
    const parsed = aiRequest.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid" }, 400);
    try {
      const signal = AbortSignal.any([lifetime, c.req.raw.signal, AbortSignal.timeout(25_000)]);
      return c.json(await kernel.manageAI(parsed.data, signal));
    } catch (error) {
      const code = (error as { code?: string })?.code;
      if (code === "incompatible") return c.json({ error: code }, 409);
      if (code === "forbidden") return c.json({ error: code }, 403);
      return c.json({ error: "unavailable" }, 503);
    }
  });
  routes.post("/reply", async c => {
    const parsed = reply.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid" }, 400);
    const resolve = waiting.get(parsed.data.requestId);
    if (!resolve) return c.json({ error: "forbidden" }, 403);
    resolve(parsed.data);
    return c.json({ ok: true });
  });
  routes.post("/provide", async c => {
    const parsed = document.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid" }, 400);
    const done = completion();
    let send: (frame: object) => void;
    let registration: ReturnType<typeof kernel.providePage>;
    try {
      registration = kernel.providePage(parsed.data, (method, input, signal) => new Promise((resolve, reject) => {
        const requestId = randomUUID();
        const cancel = () => {
          if (!waiting.delete(requestId)) return;
          send({ event: "cancel", requestId });
          reject(fault("cancelled"));
        };
        waiting.set(requestId, response => {
          waiting.delete(requestId);
          signal.removeEventListener("abort", cancel);
          if (response.failed) reject(fault("unavailable"));
          else resolve(response.result);
        });
        signal.addEventListener("abort", cancel, { once: true });
        send({ event: "invoke", requestId, method, input });
      }));
    } catch { return c.json({ error: "forbidden" }, 403); }
    return stream(c, async sink => {
      send = frame => { void sink.writeln(JSON.stringify(frame)).catch(done.resolve); };
      sink.onAbort(done.resolve);
      lifetime.addEventListener("abort", done.resolve, { once: true });
      registration.signal.addEventListener("abort", done.resolve, { once: true });
      try {
        if (lifetime.aborted || registration.signal.aborted || sink.aborted) return;
        await sink.writeln(JSON.stringify({ event: "registered" }));
        await done.promise;
      } finally {
        lifetime.removeEventListener("abort", done.resolve);
        registration.close();
      }
    });
  });
  routes.post("/connect", async c => {
    const parsed = document.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid" }, 400);
    let page: ReturnType<typeof kernel.connectPageAI>;
    try { page = kernel.connectPageAI(parsed.data); }
    catch { return c.json({ error: "forbidden" }, 403); }
    return pageStream(c, page, { message: page.message, alias: page.alias, methods: page.methods }, lifetime, live);
  });
  routes.get("/actions", c => stream(c, async sink => {
    const done = completion();
    sink.onAbort(done.resolve);
    lifetime.addEventListener("abort", done.resolve, { once: true });
    const off = kernel.watchActions(c.req.query("window") ?? "", actions => {
      void sink.writeln(JSON.stringify(actions)).catch(done.resolve);
    });
    try { if (!lifetime.aborted) await done.promise; } finally { off(); lifetime.removeEventListener("abort", done.resolve); }
  }));
  routes.post("/activate", async c => {
    const parsed = selection.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid" }, 400);
    const { sessionId, messageId, window, ...action } = parsed.data;
    try {
      const page = kernel.activatePage(action, { sessionId, messageId }, window);
      return pageStream(c, page, { actionId: action.id, message: page.message, alias: page.alias, methods: page.methods }, lifetime, live);
    } catch { return c.json({ error: "forbidden" }, 403); }
  });
  routes.post("/call", async c => {
    const parsed = call.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid" }, 400);
    const { message, method, input } = parsed.data;
    const page = live.get(message);
    if (!page) return c.json({ error: "forbidden" }, 403);
    try {
      const result = await page.call(method, input, c.req.raw.signal);
      if (!page.signal.aborted) return c.json({ result });
    } catch (error) {
      const code = (error as { code?: string })?.code;
      if (code === "timeout" || code === "forbidden" || code === "invalid") return c.json({ error: code });
    }
    return c.json({ error: "unavailable" });
  });
  return routes;
}
