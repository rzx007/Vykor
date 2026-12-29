import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const entry = resolve(cliRoot, "../../packages/plugins/src/kernel/worker-entry.mjs");
const output = resolve(cliRoot, "dist/plugin-worker.mjs");

mkdirSync(dirname(output), { recursive: true });
const result = await Bun.build({
  entrypoints: [entry],
  outdir: dirname(output),
  bundle: true,
  target: "node",
  format: "esm",
  write: false,
});
if (!result.success) {
  throw new Error(`CLI plugin worker build failed: ${result.logs.map(String).join("\n")}`);
}
const [artifact] = result.outputs;
if (!artifact || result.outputs.length !== 1) {
  throw new Error(`CLI plugin worker build produced an unexpected output set: ${result.outputs.map((item) => item.path).join(", ")}`);
}
await Bun.write(output, await artifact.text());
console.log(`Plugin worker built: ${output}`);
