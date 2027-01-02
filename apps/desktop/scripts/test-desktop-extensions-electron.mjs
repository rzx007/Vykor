import assert from "node:assert/strict"
import { fork, spawn } from "node:child_process"
import { mkdtemp, readFile, readdir, writeFile, rm } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build } from "esbuild"
import { build as buildDesktop } from "electron-vite"
import JSZip from "jszip"
import { buildSessionRecordsArchive } from "../../../examples/plugins/session-records/build.mjs"
import { buildWorkbenchArchive } from "../../../examples/plugins/sidebar-workbench/build.mjs"

const desktop = fileURLToPath(new URL("../", import.meta.url))
const root = resolve(desktop, "../..")
if (["EXCALIDRAW", "MCP_SDK", "INSPECTOR", "NOTES"].some(name => process.env["VYKOR_UI_TEST_" + name + "_ONLY"] === "1")) process.exit(0)
if (!process.argv.includes("--built")) {
  process.chdir(desktop)
  await buildDesktop({ configFile: join(desktop, "tests/plugin-apps-electron/desktop-extensions.vite.config.ts") })
}
const profile = await mkdtemp(join(tmpdir(), "vykor-desktop-extensions-"))
const dataRoot = join(profile, "data-root")
const artifacts = join(desktop, "out/desktop-extensions")
const fixture = join(root, "skills/create-plugin/templates/desktop-visuals")
const harness = join(profile, "desktop-extensions-check.cjs")
const env = { ...process.env, USERPROFILE: profile, HOME: profile }
for (const name of Object.keys(env)) if (name.startsWith("VYKOR_")) delete env[name]
delete env.ELECTRON_RUN_AS_NODE
Object.assign(env, { VYKOR_CONFIG_DIR: dataRoot, VYKOR_UI_TEST_PROFILE: profile, VYKOR_UI_TEST_DESKTOP: desktop, VYKOR_AGENT_ENVIRONMENT: "native", VYKOR_DISABLE_MODELS_FETCH: "1" })
const launch = { cwd: profile, env, windowsHide: true }
const require = createRequire(import.meta.url)
let daemon
try {
  const zip = new JSZip()
  const manifest = ".vykor-plugin/plugin.json"
  zip.file(manifest, await readFile(join(fixture, manifest)))
  for (const name of await readdir(join(fixture, "ui"))) zip.file("ui/" + name, await readFile(join(fixture, "ui", name)))
  const plugin = JSON.parse(await zip.file(manifest).async("string"))
  plugin.views.temporary = { slot: "shell.floating", title: "临时计时器", entry: "./ui/timer.html" }
  zip.file(manifest, JSON.stringify(plugin))
  const probe = await build({
    stdin: {
      contents: `import { connectDesktopHost } from "./packages/plugin-view/src/index.ts";
        window.desktopHost = connectDesktopHost();`,
      resolveDir: root,
    },
    bundle: true, write: false, platform: "browser", format: "iife",
  })
  const timer = await zip.file("ui/timer.html").async("string")
  zip.file("ui/timer.html", timer.replace("</html>", "<script>" + probe.outputFiles[0].text.replace(/<\/script/gi, "<\\/script") + "</script></html>"))
  await writeFile(join(profile, "visuals.zip"), await zip.generateAsync({ type: "nodebuffer" }))
  const updated = JSON.parse(await zip.file(manifest).async("string"))
  zip.file(manifest, JSON.stringify({ ...updated, version: "1.0.1" }))
  await writeFile(join(profile, "updated.zip"), await zip.generateAsync({ type: "nodebuffer" }))
  const { archive } = await buildSessionRecordsArchive()
  await writeFile(join(profile, "records.zip"), archive)
  const recordUpdate = await JSZip.loadAsync(archive)
  const recordManifest = JSON.parse(await recordUpdate.file(manifest).async("string"))
  recordUpdate.file(manifest, JSON.stringify({ ...recordManifest, version: "1.1.1" }))
  await writeFile(join(profile, "records-update.zip"), await recordUpdate.generateAsync({ type: "nodebuffer" }))
  const workbench = await buildWorkbenchArchive()
  await writeFile(join(profile, "workbench.zip"), workbench.archive)
  const update = await JSZip.loadAsync(workbench.archive)
  const nextManifest = JSON.parse(await update.file(manifest).async("string"))
  update.file(manifest, JSON.stringify({ ...nextManifest, version: "1.0.1" }))
  await writeFile(join(profile, "workbench-update.zip"), await update.generateAsync({ type: "nodebuffer" }))
  nextManifest.id = "example.downloads"
  nextManifest.views.workbench.permissions = ["files.download"]
  update.file(manifest, JSON.stringify(nextManifest))
  await writeFile(join(profile, "downloads.zip"), await update.generateAsync({ type: "nodebuffer" }))
  await writeFile(join(profile, "import.png"), await readFile(join(fixture, "ui/fox.png")))
  await build({ entryPoints: [join(desktop, "tests/plugin-apps-electron/desktop-extensions-check.ts")], outfile: harness,
    bundle: true, platform: "node", format: "cjs", external: ["electron"] })
  await readFile(join(artifacts, "renderer/index.html"))
  daemon = fork(join(desktop, "tests/plugin-apps-electron/desktop-extensions-daemon.mts"), [], {
    ...launch, execArgv: ["--import", pathToFileURL(require.resolve("tsx", { paths: [join(root, "apps/cli")] })).href], stdio: ["ignore", "inherit", "inherit", "ipc"],
  })
  const registry = join(dataRoot, "data/daemon/registry.json")
  for (let i = 0; ; i++) {
    if (daemon.exitCode !== null) throw new Error("验收后台提前退出 " + daemon.exitCode)
    if (await readFile(registry).then(() => true, () => false)) break
    if (i === 600) throw new Error("验收后台未就绪")
    await delay(100)
  }
  const phases = process.argv.includes("--downloads-only") ? ["downloads"] :
    process.argv.includes("--appearance-only") ? ["appearance"] :
    process.argv.includes("--workbench-only") ? ["workbench"] :
    process.argv.includes("--session-only") ? ["session"] : ["install", "restart", "session", "workbench"]
  for (const phase of phases) {
    const child = spawn(require("electron"), ["--disable-gpu", "--user-data-dir=" + join(profile, "chromium"), harness], {
      ...launch, env: { ...env, VYKOR_UI_TEST_PHASE: phase }, stdio: ["ignore", "pipe", "pipe"],
    })
    let output = "", diagnostics = ""
    child.stdout.on("data", bytes => { output += bytes; process.stdout.write(bytes) })
    child.stderr.on("data", bytes => { diagnostics += bytes; process.stderr.write(bytes) })
    const timer = setTimeout(() => child.kill(), 160_000)
    try {
      const { code, signal } = await new Promise((ok, fail) => {
        child.once("error", fail)
        child.once("exit", (code, signal) => ok({ code, signal }))
      })
      assert.equal(code, 0, `desktop-extensions ${phase} exited with ${signal ?? code}`)
      assert.ok(output.split(/\r?\n/).includes("desktop-extensions: passed " + phase))
      assert.doesNotMatch(diagnostics, /No handler registered for 'desktop-extensions:/)
    } finally { clearTimeout(timer) }
  }
} finally {
  if (daemon?.connected) {
    const exited = new Promise(resolve => daemon.once("exit", resolve))
    const timer = setTimeout(() => daemon.kill(), 8_000)
    daemon.send("close")
    await exited
    clearTimeout(timer)
  }
  await rm(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 300 })
}
