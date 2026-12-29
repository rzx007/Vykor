// Test-only esbuild replacement for channel.ts. Both directions use real Chord holds and calls.
import { createHost, defineFacet, hostKind, ipcLink, method, obj, remote, str } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT as ctx, withAbortSignal } from "@earendil-works/chord/context";
import { errorCode, fault } from "../../context.js";

function endpoint(name) {
  const address = hostKind(name)();
  const type = remote(name + ".channel", {
    version: 1, params: {}, hostAddress: () => address,
    methods: { send: method(obj({ wire: str() }), str()) },
  });
  return { address, type };
}

export function openChannel(port, handle, lost) {
  const worker = port === process;
  const local = endpoint(worker ? "worker" : "broker");
  const other = endpoint(worker ? "broker" : "worker");
  const host = createHost({ address: local.address, principal: { id: "self" }, readyTimeout: 5000 });
  const link = ipcLink(port);
  const receive = [], end = [];
  // Chord routes a get to the parent. Reserve one logical parent link in each direction.
  const lane = i => ({
    send: bytes => link.send(Buffer.concat([Buffer.from([i]), bytes])),
    onMessage: fn => { receive[i] = fn; },
    onClose: fn => { end[i] = fn; },
    close: () => link.close(),
  });
  const principal = { id: "peer" };
  host.accept(lane(worker ? 0 : 1), { principal }, ctx);
  host.connect(lane(worker ? 1 : 0), { principal }, ctx);
  link.onMessage(bytes => receive[bytes[0]](bytes.subarray(1)));
  link.onClose(() => {
    end.forEach(fn => fn());
    lost();
    void host.close(ctx);
  });
  const facet = defineFacet(h => h.serve(local.type, () => ({
    async send({ wire }, call) {
      const { body, deadline } = JSON.parse(wire);
      try {
        const value = await handle(body, { deadline, signal: call.abortSignal ?? new AbortController().signal });
        return JSON.stringify({ value });
      } catch (error) {
        return JSON.stringify({ error: errorCode(error) });
      }
    },
  })));
  const ready = host.load([{ name: "vykor.transport", facet }], ctx);
  let held;
  return {
    close: () => link.close(),
    async request(body, options = {}) {
      const deadline = options.deadline ?? Date.now() + 10000;
      const timer = AbortSignal.timeout(Math.max(0, deadline - Date.now()));
      const signal = options.signal ? AbortSignal.any([options.signal, timer]) : timer;
      await ready;
      held ??= host.get(other.type, {}, ctx);
      const ref = await held;
      const result = JSON.parse(await ref.send({ wire: JSON.stringify({ body, deadline }) }, withAbortSignal(signal, ctx)));
      if (result.error) throw fault(result.error);
      return result.value;
    },
  };
}
