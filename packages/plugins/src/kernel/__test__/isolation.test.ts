import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { processRuntime } from "../process.js";
import { sample } from "./fixtures/packages.js";
import { create, dir, read } from "./helpers.js";

it("measures OS access in the packaged worker using only disposable resources", async () => {
  const root = fileURLToPath(new URL("../../../../../", import.meta.url));
  const build = createRequire(join(root, "apps/desktop/package.json"))("esbuild").build;
  const worker = join(dir, "worker.mjs");
  await build({ entryPoints: [join(root, "packages/plugins/src/kernel/worker-entry.mjs")],
    outfile: worker, bundle: true, platform: "node", format: "esm" });
  const file = join(dir, "outside-package.txt");
  await writeFile(file, "test-only");
  const server = createServer((_request, response) => response.end("test-only"));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  vi.stubEnv("VYKOR_PROBE_PRIVATE", "test-only");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw Error("No loopback server");
    const source = await sample(dir, "organizer", { service: { entry: "./service.mjs", provides: {
      probe: { contract: "example.probe@1", schema: "./probe.json" },
    } } }, `
      import { readFile } from "node:fs/promises"
      import { execFileSync } from "node:child_process"
      async function check(fn) {
        try { return await fn() === "test-only" }
        catch (error) {
          const code = error.cause?.code ?? error.code
          if (["EPERM", "EACCES", "ERR_ACCESS_DENIED"].includes(code)) return false
          throw error
        }
      }
      export function activate(ctx) {
        ctx.provide("probe", { async inspect() {
          return {
            file: await check(() => readFile(${JSON.stringify(file)}, "utf8")),
            network: await check(async () => (await fetch("http://127.0.0.1:${address.port}/")).text()),
            environment: process.env.VYKOR_PROBE_PRIVATE === "test-only",
            child: await check(() => execFileSync(process.execPath, ["-e", "process.stdout.write('test-only')"],
              { windowsHide: true, encoding: "utf8", timeout: 3000 })),
          }
        } })
      }
    `);
    await writeFile(join(source, "probe.json"), JSON.stringify({ methods: { inspect: { input: {},
      output: { file: "boolean", network: "boolean", environment: "boolean", child: "boolean" },
    } } }));
    const plugin = await read(source);
    const kernel = create([plugin], { launch: (info, bridge) => processRuntime(info, bridge, { worker }) });
    const caller = kernel.connect("probe", plugin.manifest.id, "probe", ["inspect"]);
    const observed = await caller.inspect!({});
    const pid = kernel.status(plugin.manifest.id)?.pid;
    expect(pid).toBeTruthy();
    expect(pid).not.toBe(process.pid);
    console.info("Worker access", process.platform, observed);
    expect(observed).toMatchObject({ environment: false });
    if (process.env.VYKOR_REQUIRE_OS_ISOLATION === "1")
      expect(observed).toEqual({ file: false, network: false, environment: false, child: false });
  } finally {
    vi.unstubAllEnvs();
    server.closeAllConnections();
    await new Promise<void>(done => server.close(() => done()));
  }
}, 60_000);
