import type { ChildProcess } from "node:child_process";
import { cancelled, errorCode, fault, type Control } from "./context.js";

type Port = ChildProcess | NodeJS.Process;
type Handler = (body: any, control: Control) => Promise<unknown>;
type Frame =
  | { type: "call"; id: number; deadline: number; body: unknown }
  | { type: "cancel"; id: number }
  | { type: "result"; id: number; value?: unknown; error?: string };

/** Request numbers are local to one direction of one fork. Never share maps across connections. */
export function openChannel(port: Port, handle: Handler, lost: () => void) {
  let serial = 0;
  let closed = false;
  const pending = new Map<number, (result: unknown, error?: Error) => void>();
  const running = new Map<number, AbortController>();

  function close() {
    if (closed) return;
    closed = true;
    port.off("message", receive);
    for (const finish of pending.values()) finish(undefined, fault("unavailable"));
    for (const controller of running.values()) controller.abort(fault("unavailable"));
    running.clear();
    lost();
  }

  function send(frame: Frame) {
    if (closed) return;
    if (!port.connected) return close();
    try {
      port.send!(frame, undefined, undefined, (err: Error | null) => { if (err) close(); });
    } catch { close(); }
  }

  function receive(frame: Frame) {
    if (!Number.isSafeInteger(frame?.id) || frame.id < 1) return;
    const { id } = frame;
    if (frame.type === "result") {
      pending.get(id)?.(frame.value, frame.error ? fault(errorCode({ code: frame.error })) : undefined);
    } else if (frame.type === "cancel") {
      running.get(id)?.abort(fault("cancelled"));
    } else if (frame.type === "call" && !running.has(id)) {
      if (!Number.isSafeInteger(frame.deadline)) return;
      const deadline = Math.min(frame.deadline, Date.now() + 90_000);
      if (deadline <= Date.now()) {
        send({ type: "result", id, error: "timeout" });
        return;
      }
      const controller = new AbortController();
      running.set(id, controller);
      const timer = setTimeout(() => controller.abort(fault("timeout")), deadline - Date.now());
      const finish = (value: unknown, error?: string) => {
        if (running.get(id) !== controller) return;
        running.delete(id);
        clearTimeout(timer);
        send({ type: "result", id, value, error });
      };
      const { signal } = controller;
      signal.addEventListener("abort", () => finish(undefined, cancelled(signal).code), { once: true });
      handle(frame.body, { signal, deadline }).then(value => finish(value), error => finish(undefined, errorCode(error)));
    }
  }
  port.on("message", receive);
  port.once("disconnect", close);
  port.once("error", close);
  port.once("exit", close);

  async function request(body: unknown, options: Partial<Control> = {}) {
    if (closed) throw fault("unavailable");
    if (options.signal?.aborted) throw cancelled(options.signal);
    const id = ++serial;
    const deadline = options.deadline ?? Date.now() + 10000;
    if (deadline <= Date.now()) throw fault("timeout");
    return new Promise<unknown>((resolve, reject) => {
      const abort = () => {
        send({ type: "cancel", id });
        pending.get(id)?.(undefined, options.signal?.aborted ? cancelled(options.signal) : fault("timeout"));
      };
      const timer = setTimeout(abort, deadline - Date.now());
      pending.set(id, (value, error) => {
        pending.delete(id);
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", abort);
        if (error) reject(error);
        else resolve(value);
      });
      options.signal?.addEventListener("abort", abort, { once: true });
      send({ type: "call", id, deadline, body });
    });
  }

  return { request, close };
}
