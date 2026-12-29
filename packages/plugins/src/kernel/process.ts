import { fork } from "node:child_process";
import { openChannel } from "./channel.js";
import { fault, until, type Bridge, type InstanceInfo, type Runtime } from "./context.js";

export function processRuntime(info: InstanceInfo, bridge: Bridge,
  options: { worker: string | URL; versions?: number[] }): Runtime {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ["PATH", "SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR", "LANG"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = "1";
  const child = fork(options.worker, [], {
    env, execArgv: [], serialization: "advanced", stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  const exited = new Promise<void>(resolve => {
    child.once("exit", () => resolve());
    child.once("error", () => { if (!child.pid) resolve(); });
  });
  let loading = false;
  let disposing = false;
  let disconnected = false;

  const channel = openChannel(child, async (body, control) => {
    if (!loading || !body) throw fault("forbidden");
    if (body.kind === "state" && typeof body.id === "string") {
      bridge.emit?.(body.id, body.frame);
      return;
    }
    if (body.kind === "watch" && Number.isSafeInteger(body.id) && typeof body.enabled === "boolean") {
      bridge.watch(body.id, body.enabled);
      return;
    }
    if (body.kind !== "dependency" || typeof body.token !== "string" || typeof body.method !== "string") {
      throw fault("forbidden");
    }
    // The closure selects the calling instance. No plugin identity or destination comes from the wire.
    return bridge.call(body.token, body.method, body.input, { ...control, cleanup: body.cleanup === true });
  }, () => {
    disconnected = true;
    if (!disposing) bridge.lost();
  });
  return {
    pid: child.pid,
    async activate() {
      const versions = options.versions ?? [1];
      const hello = await channel.request({ kind: "hello", versions, generation: info.generation }) as
        { version?: number; generation?: string } | null;
      if (hello?.generation !== info.generation || hello.version !== 1 || !versions.includes(hello.version)) {
        throw fault("incompatible");
      }
      loading = true;
      await channel.request({ kind: "activate", info });
    },
    invoke(alias, method, input, control) {
      return channel.request({ kind: "invoke", alias, method, input, subscription: control.subscription, cleanup: control.cleanup }, control);
    },
    unsubscribe(id) {
      if (!disconnected && !disposing) channel.request({ kind: "unsubscribe", id }).catch(() => channel.close());
    },
    updateExtensions(snapshot) {
      if (!loading) info.extensions = snapshot;
      else if (!disconnected && !disposing) channel.request({ kind: "extensions", snapshot }).catch(() => channel.close());
    },
    update(alias, ref) {
      if (ref) info.refs[alias] = ref;
      else delete info.refs[alias];
      if (loading) channel.request({ kind: "update", alias, ref }).catch(() => channel.close());
    },
    async dispose(graceful) {
      disposing = true;
      let errors = 0;
      if (loading && !disconnected) {
        try {
          const result = await channel.request({ kind: "dispose", graceful }, { deadline: Date.now() + 3000 });
          errors = typeof result === "number" && Number.isSafeInteger(result) && result >= 0 ? result : 1;
        } catch { errors++; }
      }
      channel.close();
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await until(exited, AbortSignal.timeout(5000));
      return errors;
    },
  };
}
