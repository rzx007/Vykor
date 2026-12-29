import { errorCode, fault, type StateFrame } from "./context.js";

/** One listener owns one remote subscription at a time, including while its snapshot is pending. */
export function watchState(
  connect: (signal: AbortSignal, emit: (frame: StateFrame) => void, lost: () => void) => Promise<StateFrame>,
  notify: (frame: StateFrame) => void,
  stopped: (code: string) => void,
) {
  let current: AbortController | undefined;
  let closed = false;
  let retry: NodeJS.Timeout | undefined;
  let failures = 0;
  function cancel() {
    closed = true;
    clearTimeout(retry);
    current?.abort();
  }
  function fail(error: unknown) {
    const code = errorCode(error);
    if (closed) return;
    if (code === "unavailable" && ++failures <= 3) {
      current?.abort();
      retry = setTimeout(start, 100 * failures);
      return;
    }
    cancel();
    stopped(code);
  }
  function start() {
    if (closed) return;
    const controller = current = new AbortController();
    const { signal } = controller;
    let revision: number | undefined;
    const buffered: StateFrame[] = [];
    function resync() {
      if (signal.aborted) return;
      controller.abort();
      retry = setTimeout(start, 0);
    }
    function deliver(frame: StateFrame) {
      if (signal.aborted) return;
      if (revision !== undefined && frame.revision <= revision) return;
      if (revision !== undefined && frame.revision !== revision + 1) return resync();
      revision = frame.revision;
      try { notify(frame); } catch { fail(fault("invalid")); }
    }
    const update = (frame: StateFrame) => {
      if (revision !== undefined) deliver(frame);
      else if (buffered.length < 64) buffered.push(frame);
      else resync();
    };
    connect(signal, update, () => {
      if (!signal.aborted) fail(fault("unavailable"));
    }).then(snapshot => {
      if (signal.aborted) return;
      failures = 0;
      deliver(snapshot);
      for (const frame of buffered) deliver(frame);
    }, error => {
      if (!signal.aborted) fail(error);
    });
  }
  start();
  return cancel;
}
