import { openChannel } from "./channel.js";
import { fault, localRuntime } from "./context.js";

let generation;
let runtime;
const channel = openChannel(process, async (body, control) => {
  if (!generation && body.kind === "hello") {
    if (!body.versions.includes(1) || !body.generation) throw fault("incompatible");
    generation = body.generation;
    return { generation, version: 1 };
  }
  if (!generation) throw fault("incompatible");
  if (body.kind === "activate" && !runtime && body.info.generation === generation) {
    runtime = localRuntime(body.info, {
      call: (token, method, input, options) =>
        channel.request({ kind: "dependency", token, method, input, cleanup: options.cleanup }, options),
      emit: (id, frame) => {
        channel.request({ kind: "state", id, frame }).catch(() => channel.close());
      },
      watch: (id, enabled) => {
        channel.request({ kind: "watch", id, enabled }).catch(() => channel.close());
      },
    });
    return runtime.activate();
  }
  if (!runtime) throw fault("unavailable");
  if (body.kind === "invoke") return runtime.invoke(body.alias, body.method, body.input, { ...control, subscription: body.subscription, cleanup: body.cleanup });
  if (body.kind === "unsubscribe") return runtime.unsubscribe(body.id);
  if (body.kind === "extensions") return runtime.updateExtensions(body.snapshot);
  if (body.kind === "update") return runtime.update(body.alias, body.ref);
  if (body.kind === "dispose") return runtime.dispose(body.graceful);
  throw fault("invalid");
}, () => process.exit(0));
