import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { inspectCodeGraphData, isReadyStatus, LOCK_NAME, normalizeProjectRoot, readStatus, resolveRuntime, runInitializationWorker } from "./internal.js"
import { createMultiProjectIndexingGate, createOutputFramer } from "./indexing.mjs"
import { tryLock } from "./index-slot.js"
import { resolveGitProjectRoot } from "./project.mjs"

function report(message) {
  process.stderr.write(`[opencode-codegraph-bridge] ${message}\n`)
}

function fail(message) {
  report(message)
  process.exitCode = 1
}

/** Whether an external initialization worker still owns this project. @param {string} dataDir */
function hasLiveInitLock(dataDir) {
  try {
    const owner = JSON.parse(readFileSync(join(dataDir, LOCK_NAME, "owner.json"), "utf8"))
    if (!Number.isInteger(owner.pid) || owner.pid <= 0) return false
    try {
      process.kill(owner.pid, 0)
      return true
    } catch (error) {
      return error?.code === "EPERM"
    }
  } catch {
    return false
  }
}

async function indexWithSlot(runtime, root, signal) {
  while (!signal.aborted) {
    for (let n = 0; n < 2; n++) {
      const slot = tryLock(n, "launcher")
      if (!slot) continue
      try {
        // A killed launcher may still have a live worker draining its index.
        const worker = tryLock(n, "worker")
        if (!worker) continue
        worker.close()
        if (normalizeProjectRoot(root, root).root !== root) throw new Error(`项目根目录已变更：${root}`)
        return await runInitializationWorker(runtime, root, signal, n)
      } finally {
        slot.close()
      }
    }
    try {
      await delay(500, undefined, { signal })
    } catch {
      return { success: false, message: "初始化已取消" }
    }
  }
  return { success: false, message: "初始化已取消" }
}

/** @typedef {{ phase: "idle" | "external" | "initializing" | "ready" | "failed", message?: string }} ProjectState */

/** @param {ReturnType<typeof resolveRuntime>} runtime */
function createProjectTracker(runtime) {
  /** @type {Map<string, ProjectState>} */
  const states = new Map()
  /** @param {string} root @param {AbortSignal} signal */
  async function checkProject(root, signal) {
    /** @type {ProjectState} */
    const state = states.get(root) || { phase: "idle" }
    states.set(root, state)
    if (state.phase === "ready") {
      const safety = inspectCodeGraphData(root)
      if (safety.ok && existsSync(safety.dbPath) && !hasLiveInitLock(safety.dataDir)) return { action: "forward" }
      state.phase = "idle"
    }
    const safety = inspectCodeGraphData(root)
    if (!safety.ok) {
      state.phase = "failed"
      state.message = safety.reason
      return { action: "fail", message: safety.reason }
    }
    if (hasLiveInitLock(safety.dataDir)) {
      // The session hook or another launcher already owns the first index.
      state.phase = "external"
      return { action: "initializing" }
    }
    if (state.phase === "initializing") return { action: "initializing" }
    if (existsSync(safety.dbPath)) {
      const current = await readStatus(runtime, root, 5_000, signal)
      if (current.ok && isReadyStatus(current.status, root)) {
        state.phase = "ready"
        return { action: "forward" }
      }
      state.phase = "failed"
      state.message = `已有数据库但索引未达到可用条件，请手动运行 CodeGraph 修复命令，不会删除或重建。`
      return { action: "fail", message: state.message }
    }
    if (state.phase === "failed") return { action: "fail", message: state.message || "未知错误" }
    state.phase = "initializing"
    void indexWithSlot(runtime, root, signal).then((result) => {
      if (signal.aborted) return
      if (result?.success) state.phase = "ready"
      else {
        state.phase = "failed"
        state.message = result?.message || "未知错误"
        report(`首次初始化失败：${state.message}`)
      }
    }).catch((error) => {
      if (signal.aborted) return
      state.phase = "failed"
      state.message = error?.message || String(error)
      report(`首次初始化异常：${state.message}`)
    })
    return { action: "initializing" }
  }
  return { checkProject }
}

async function runInit(runtime, root, safety, signal) {
  if (existsSync(safety.dbPath)) {
    const current = await readStatus(runtime, root, undefined, signal)
    if (signal.aborted) return
    if (current.ok && isReadyStatus(current.status, root, true)) return
    fail(`已有数据库但索引未达到可用条件：${safety.dbPath}；请手动运行 CodeGraph 修复命令，不会删除或重建。`)
    return
  }
  const result = await indexWithSlot(runtime, root, signal)
  if (signal.aborted) return
  if (!result?.success) fail(`首次初始化失败：${result?.message || "未知错误"}`)
}

async function main() {
  // Antigravity starts the plugin MCP with the plugin directory as cwd and may
  // share one process across workspaces, so the project cannot come from cwd.
  const explicitRoot = process.env.CODEGRAPH_BRIDGE_PROJECT || ""
  const controller = new AbortController()
  const abort = () => { controller.abort() }
  if (explicitRoot && process.env.CODEGRAPH_BRIDGE_ACTION === "init") {
    const project = normalizeProjectRoot(explicitRoot, explicitRoot)
    if (!project.root) {
      fail(`MCP 未启动：${project.reason}`)
      return
    }
    const safety = inspectCodeGraphData(project.root)
    process.on("SIGTERM", abort)
    process.on("SIGINT", abort)
    try {
      if (!safety.ok) {
        fail(`自动初始化已跳过：${safety.reason}`)
        return
      }
      const runtime = resolveRuntime()
      await runInit(runtime, project.root, safety, controller.signal)
    } finally {
      process.removeListener("SIGTERM", abort)
      process.removeListener("SIGINT", abort)
    }
    return
  }
  let project = { root: null }
  if (explicitRoot) {
    project = normalizeProjectRoot(explicitRoot, explicitRoot)
    if (!project.root) {
      fail(`MCP 未启动：${project.reason}`)
      return
    }
  }
  const safety = project.root ? inspectCodeGraphData(project.root) : { ok: true }
  const runtime = resolveRuntime()
  const { checkProject } = createProjectTracker(runtime)
  const resolveTarget = (projectPath) => {
    if (typeof projectPath === "string" && projectPath) return resolveGitProjectRoot(projectPath, "Antigravity").root
    return project.root
  }
  // The native entry owns its stdio and re-execs itself for detached daemons.
  const env = { ...process.env, CODEGRAPH_NO_DOWNLOAD: "1" }
  // Keep the handshake usable without letting native discovery follow a rejected link.
  if (project.root && !safety.ok) env.CODEGRAPH_DIR = `.codegraph-disabled-${randomUUID()}`
  const child = spawn(runtime.nodePath, ["--liftoff-only", "--disable-warning=ExperimentalWarning",
    runtime.cliPath, "serve", "--mcp", ...(project.root ? ["--path", project.root] : [])], {
    cwd: project.root || process.cwd(), stdio: ["pipe", "pipe", "inherit"], env,
  })
  const gate = createMultiProjectIndexingGate(process.stdout, resolveTarget, (root) => checkProject(root, controller.signal))
  const frames = createOutputFramer()
  function stop() {
    if (controller.signal.aborted) return
    abort()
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
  child.once("error", (error) => { report(error.message); process.exitCode = 1; stop() })
  child.once("close", (code) => {
    if (!controller.signal.aborted) process.exitCode = code ?? 1
    stop()
  })
  child.stdout.pipe(frames).pipe(process.stdout, { end: false })
  process.stdin.pipe(gate).pipe(child.stdin)
  // An explicit --project keeps the "index on start" behavior of older versions.
  if (project.root) void checkProject(project.root, controller.signal)
}

main().catch((error) => fail(error?.message || String(error)))
