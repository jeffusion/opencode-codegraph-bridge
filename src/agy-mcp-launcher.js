import { setTimeout as delay } from "node:timers/promises"
import codegraph from "@colbymchenry/codegraph"
import { existsSync } from "node:fs"
import { inspectCodeGraphData, isReadyStatus, normalizeProjectRoot, readStatus, resolveRuntime, runInitializationWorker } from "./internal.js"
import { tryLock } from "./index-slot.js"

const { MCPServer } = codegraph

function report(message) {
  process.stderr.write(`[opencode-codegraph-bridge] ${message}\n`)
}

function fail(message) {
  report(message)
  process.exitCode = 1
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

async function initialize(runtime, root, inspection, signal) {
  if (!inspection.ok) {
    if (!signal.aborted) report(`自动初始化已跳过：${inspection.reason}`)
    return
  }
  if (existsSync(inspection.dbPath)) {
    const current = await readStatus(runtime, root, undefined, signal)
    if (signal.aborted) return
    if (current.ok && isReadyStatus(current.status, root, true)) return
  }
  const result = await indexWithSlot(runtime, root, signal)
  if (signal.aborted) return
  if (!result?.success) report(`首次初始化失败：${result?.message || "未知错误"}`)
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
  if (!explicitRoot) {
    // Global multi-project mode: register tools immediately and let every call
    // select its project through the `projectPath` tool argument.
    await new MCPServer().start()
    return
  }
  const project = normalizeProjectRoot(explicitRoot, explicitRoot)
  if (!project.root) {
    fail(`MCP 未启动：${project.reason}`)
    return
  }
  const safety = inspectCodeGraphData(project.root)
  const runtime = resolveRuntime()
  const controller = new AbortController()
  const abort = () => { controller.abort() }
  if (process.env.CODEGRAPH_BRIDGE_ACTION === "init") {
    process.on("SIGTERM", abort)
    process.on("SIGINT", abort)
    try {
      if (!safety.ok) {
        fail(`自动初始化已跳过：${safety.reason}`)
        return
      }
      await runInit(runtime, project.root, safety, controller.signal)
    } finally {
      process.removeListener("SIGTERM", abort)
      process.removeListener("SIGINT", abort)
    }
    return
  }
  const server = new MCPServer(project.root)
  const serving = server.start()
  process.once("SIGTERM", abort)
  process.once("SIGINT", abort)
  process.stdin.once("end", abort)
  process.stdin.once("close", abort)
  void initialize(runtime, project.root, safety, controller.signal)
    .catch((error) => {
      if (!controller.signal.aborted) report(`首次初始化异常：${error?.message || String(error)}`)
    })
    .finally(() => {
      process.removeListener("SIGTERM", abort)
      process.removeListener("SIGINT", abort)
      process.stdin.removeListener("end", abort)
      process.stdin.removeListener("close", abort)
    })
  await serving
}

main().catch((error) => fail(error?.message || String(error)))
