import assert from "node:assert/strict"
import { execFile, fork, spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"

const exec = promisify(execFile)
const fixture = fileURLToPath(new URL("../pty-cleanup-fixture.mjs", import.meta.url))
const alive = pid => { try { process.kill(pid, 0); return true } catch (error) { if (error.code === "ESRCH") return false; throw error } }

// Closing before list collection, or forgetting the conout worker, breaks these real processes.
for (const scenario of ["immediate", "ready", "tree", "repeated", "after-exit", "natural", "exit-during-kill"]) {
  test(`Windows PTY cleanup: ${scenario}`, { skip: process.platform !== "win32", timeout: 15_000 }, async () => {
    const directory = await mkdtemp(join(tmpdir(), "vykor-pty-cleanup-"))
    const started = Date.now()
    const host = spawn(process.execPath, [fixture, "host", scenario, join(directory, "pids.json")], {
      windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    })
    let stdout = ""
    let stderr = ""
    let timedOut = false
    host.stdout.on("data", bytes => { stdout += bytes })
    host.stderr.on("data", bytes => { stderr += bytes })
    const timer = setTimeout(() => {
      timedOut = true
      void exec("taskkill.exe", ["/PID", String(host.pid), "/T", "/F"], { windowsHide: true }).catch(() => {})
    }, 8_000)
    const result = await new Promise((resolve, reject) => {
      host.once("error", reject)
      host.once("close", (code, signal) => resolve({ code, signal }))
    }).finally(() => clearTimeout(timer))
    const events = stdout.trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))
    const pids = new Set(events.flatMap(event => event.type === "created" ? [event.pid] : event.type === "pids" ? [event.root, event.child].filter(Boolean) : []))
    const remaining = [...pids].filter(alive)
    const evidence = { scenario, hostPid: host.pid, durationMs: Date.now() - started, ...result, timedOut, events, remaining, stderr }
    try {
      if (process.env.VYKOR_PTY_EVIDENCE_DIR) await writeFile(join(process.env.VYKOR_PTY_EVIDENCE_DIR, `${scenario}.json`), JSON.stringify(evidence, null, 2))
      assert.equal(timedOut, false, `PTY host did not exit naturally: ${JSON.stringify(evidence)}`)
      assert.equal(result.code, 0, JSON.stringify(evidence))
      assert.equal(stderr, "", `Unexpected cleanup error: ${stderr}`)
      assert.ok(Number.isInteger(events.find(event => event.type === "pty-exit")?.exitCode), "The PTY must confirm an actual exit code")
      if (!["after-exit", "natural"].includes(scenario)) {
        const dispatched = events.findIndex(event => event.type === "kill-dispatched")
        assert.ok(dispatched >= 0 && dispatched < events.findIndex(event => event.type === "pty-exit"), "A kill request must precede the verified exit")
      }
      if (scenario === "natural") assert.deepEqual(events.find(event => event.type === "checked-before-host-exit")?.remaining, [], "The child must exit before its PTY host, after the root exits first")
      if (["tree", "repeated", "after-exit", "natural", "exit-during-kill"].includes(scenario)) assert.equal(pids.size, 2, "The regression must include a real child process")
      assert.deepEqual(remaining, [], "PTY processes survived cleanup")
    } finally {
      await Promise.all(remaining.map(pid => exec("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }).catch(() => {})))
      await rm(directory, { recursive: true, force: true })
    }
  })
}

test("Windows console lookup distinguishes a live target failure from a confirmed exit", { skip: process.platform !== "win32", timeout: 10_000 }, async () => {
  const packagePath = process.env.VYKOR_PTY_MODULE ?? fileURLToPath(new URL("../../node_modules/node-pty", import.meta.url))
  const helper = join(packagePath, "lib/conpty_console_list_agent.js")
  const target = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    detached: true, windowsHide: true, stdio: "ignore",
  })
  const lookup = () => new Promise((resolve, reject) => {
    const child = fork(helper, [String(target.pid)], { execArgv: [], windowsHide: true, stdio: ["ignore", "ignore", "pipe", "ipc"] })
    let stderr = ""
    let message
    child.stderr.on("data", bytes => { stderr += bytes })
    child.on("message", value => { message = value })
    child.once("error", reject)
    child.once("close", code => resolve({ code, stderr, message }))
  })
  try {
    const live = await lookup()
    assert.equal(alive(target.pid), true)
    assert.equal(live.code, 1)
    assert.match(live.stderr, /AttachConsole failed/, "A real lookup failure for a live process must stay visible")
    const exited = once(target, "exit")
    target.kill()
    await exited
    const gone = await lookup()
    if (process.env.VYKOR_PTY_EVIDENCE_DIR) await writeFile(join(process.env.VYKOR_PTY_EVIDENCE_DIR, "console-lookup.json"), JSON.stringify({ targetPid: target.pid, liveFailure: live, confirmedExit: gone }, null, 2))
    assert.equal(gone.code, 0, gone.stderr)
    assert.equal(gone.stderr, "")
    assert.deepEqual(gone.message, { consoleProcessList: [] })
  } finally {
    if (alive(target.pid)) target.kill()
  }
})
