import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { basename, join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { inspectCodeGraphData, isReadyStatus, LOCK_NAME, normalizeProjectRoot, readStatus, resolveRuntime, runInitializationWorker } from "./internal.js"
import { createIndexingGate, createOutputFramer } from "./indexing.mjs"
import { tryLock } from "./index-slot.js"

function report(message) {
  process.stderr.write(`[opencode-codegraph-bridge] ${message}\n`)
}

async function index(runtime, root, signal) {
  while (!signal.aborted) {
    for (let n = 0; n < 2; n++) {
      const slot = tryLock(n, "launcher")
      if (!slot) continue
      try {
        // A killed launcher may still have a live worker draining its index.
        const worker = tryLock(n, "worker")
        if (!worker) continue
        worker.close()
        if (normalizeProjectRoot(root).root !== root) throw new Error(`项目根目录已变更：${root}`)
        return await runInitializationWorker(runtime, root, signal, n)
      } finally {
        slot.close()
      }
    }
    await delay(500, undefined, { signal })
  }
}

async function main() {
  const { root, reason } = normalizeProjectRoot(process.cwd())
  if (!root) throw new Error(reason)
  // On Windows drives under WSL, newer CodeGraph versions may select .codegraph-wsl.
  if (!process.env.CODEGRAPH_DIR?.trim() && process.platform === "linux" && /^\/mnt\/[a-z](?:\/|$)/i.test(root)) {
    const { default: sdk } = await import("@colbymchenry/codegraph")
    process.env.CODEGRAPH_DIR = basename(sdk.getCodeGraphDir(root))
  }
  const runtime = resolveRuntime()
  const safety = inspectCodeGraphData(root)
  const controller = new AbortController()
  const { signal } = controller
  const state = { phase: "idle" }
  async function ready(data = inspectCodeGraphData(root)) {
    if (!safety.ok || !data.ok || !existsSync(data.dbPath) || existsSync(join(data.dataDir, LOCK_NAME))) return false
    const current = await readStatus(runtime, root, 5_000, signal)
    return current.ok && isReadyStatus(current.status, root)
  }
  function failed(message) {
    if (signal.aborted) return
    state.phase = "failed"
    state.message = message
    report(`首次初始化失败：${message}`)
  }
  async function start() {
    state.phase = "initializing"
    if (!safety.ok) return failed(safety.reason)
    const data = inspectCodeGraphData(root)
    if (!data.ok) return failed(data.reason)
    if (await ready(data)) { state.phase = "ready"; return }
    if (signal.aborted) return
    void index(runtime, root, signal).then(result => {
      if (result?.success) state.phase = "ready"
      else failed(result?.message)
    }).catch(error => failed(error.message))
  }

  // The native entry owns its stdio and re-execs itself for detached daemons.
  const env = { ...process.env, CODEGRAPH_NO_DOWNLOAD: "1" }
  // Keep OpenCode's handshake usable without letting native discovery follow a rejected link.
  if (!safety.ok) env.CODEGRAPH_DIR = `.codegraph-disabled-${randomUUID()}`
  const child = spawn(runtime.nodePath, ["--liftoff-only", "--disable-warning=ExperimentalWarning",
    runtime.cliPath, "serve", "--mcp", "--path", root], {
    cwd: root, stdio: ["pipe", "pipe", "inherit"], env,
  })
  const gate = createIndexingGate(root, state, process.stdout, ready, start)
  const frames = createOutputFramer()
  function stop() {
    if (signal.aborted) return
    controller.abort()
    process.stdin.unpipe(gate)
    process.stdin.pause()
    gate.destroy()
    child.stdin.end()
    if (child.exitCode === null && child.signalCode === null && child.pid) {
      child.kill("SIGTERM")
      const timer = setTimeout(() => child.kill("SIGKILL"), 6_000)
      child.once("close", () => clearTimeout(timer))
    }
  }
  process.on("SIGTERM", stop)
  process.on("SIGINT", stop)
  const parent = process.ppid
  setInterval(() => { if (process.ppid !== parent) stop() }, 1_000).unref()
  process.stdin.once("end", stop)
  process.stdin.once("close", stop)
  for (const stream of [process.stdin, process.stdout, gate, frames, child.stdin, child.stdout]) stream.once("error", stop)
  child.once("error", error => { report(error.message); process.exitCode = 1; stop() })
  child.once("close", code => {
    if (!signal.aborted) process.exitCode = code ?? 1
    stop()
  })
  child.stdout.pipe(frames).pipe(process.stdout, { end: false })
  process.stdin.pipe(gate).pipe(child.stdin)
}

main().catch(error => {
  report(error.message)
  process.exitCode = 1
})
