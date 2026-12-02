import { spawn } from "node:child_process"
import { readFile, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { basename } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"

// Delay the real helper in one case so the terminal can exit before AttachConsole.
if (basename(process.argv[1]).startsWith("conpty_console_list_agent")) {
  await delay(200)
} else if (process.argv[2] === "program") {
  const [scenario, statePath] = process.argv.slice(3)
  const child = ["tree", "repeated", "exit-during-kill", "after-exit", "natural"].includes(scenario)
    ? spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" })
    : undefined
  await writeFile(statePath, JSON.stringify({ root: process.pid, ...(child ? { child: child.pid } : {}) }))
  console.log("READY")
  const exit = () => {
    if (child) { child.once("exit", () => process.exit(0)); child.kill() }
    else process.exit(0)
  }
  process.stdin.on("data", exit)
  if (scenario === "after-exit") setTimeout(exit, 100)
  if (scenario === "natural") setTimeout(() => process.exit(0), 100)
  setInterval(() => {}, 1000)
} else if (process.argv[2] === "host") {
  const [scenario, statePath] = process.argv.slice(3)
  const { spawn: spawnPty } = createRequire(import.meta.url)(process.env.VYKOR_PTY_MODULE ?? "../node_modules/node-pty")
  if (scenario === "exit-during-kill") process.execArgv.push("--import", import.meta.url)
  const terminal = spawnPty(process.execPath, [fileURLToPath(import.meta.url), "program", scenario, statePath], {
    cwd: process.cwd(), env: process.env, cols: 80, rows: 24,
  })
  const report = event => console.log(JSON.stringify(event))
  report({ type: "created", pid: terminal.pid })
  const kill = () => { terminal.kill(); report({ type: "kill-dispatched" }) }
  let ready = false
  let transcript = ""
  terminal.onData(data => {
    transcript += data
    if (ready || !transcript.includes("READY")) return
    ready = true
    void readFile(statePath, "utf8").then(contents => {
      report({ type: "pids", ...JSON.parse(contents) })
      if (["after-exit", "natural", "immediate"].includes(scenario)) return
      if (scenario === "exit-during-kill") terminal.write("exit\r")
      kill()
      if (scenario === "repeated") kill()
    })
  })
  terminal.onExit(({ exitCode }) => {
    report({ type: "pty-exit", exitCode })
    if (scenario === "after-exit") { kill(); kill() }
    if (scenario === "natural") {
      void delay(2500).then(() => readFile(statePath, "utf8")).then(contents => {
        const remaining = Object.values(JSON.parse(contents)).filter(pid => {
          try { process.kill(pid, 0); return true } catch (error) { if (error.code === "ESRCH") return false; throw error }
        })
        report({ type: "checked-before-host-exit", remaining })
      })
    }
  })
  if (scenario === "immediate") kill()
}
