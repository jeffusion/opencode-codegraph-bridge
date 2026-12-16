import { createRequire } from "node:module"
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { hasVerifiedPackagePlugin, runV2AutoUpdate } from "./auto-update-v2.js"
import { dirname, join, parse } from "node:path"
import { fileURLToPath } from "node:url"
import { spawn } from "node:child_process"

import { normalizeProjectRoot, normalizeRealpath } from "./project.mjs"
import { SYSTEM_PROMPT } from "./guidance.mjs"
export { normalizeProjectRoot } from "./project.mjs"

const require = createRequire(import.meta.url)
const LOCK_NAME = ".opencode-codegraph-auto.init.lock"
const MAX_OUTPUT = 16 * 1024
const STATUS_TIMEOUT_MS = 20_000
const WORKER_TIMEOUT_MS = 10 * 60_000

/** @typedef {{ enabled?: boolean }} CodeGraphBridgeOptions */
/** @typedef {{ nodePath: string, cliPath: string, workerPath: string, launcherPath: string }} Runtime */

/**
 * Resolve only files from this plugin's own dependency tree. In particular,
 * this deliberately does not use process.execPath: OpenCode may be running in
 * Bun, while CodeGraph's bundled Node is required for node:sqlite/WASM.
 *
 * @returns {Runtime}
 */
export function resolveRuntime() {
  const packageJson = require.resolve("@colbymchenry/codegraph/package.json")
  const packageRequire = createRequire(packageJson)
  const platformPackage = `@colbymchenry/codegraph-${process.platform}-${process.arch}`
  const nodeName = process.platform === "win32" ? "node.exe" : "node"
  return {
    nodePath: realpathSync(packageRequire.resolve(`${platformPackage}/${nodeName}`)),
    cliPath: realpathSync(packageRequire.resolve(`${platformPackage}/lib/dist/bin/codegraph.js`)),
    workerPath: realpathSync(join(dirname(fileURLToPath(import.meta.url)), "worker.js")),
    launcherPath: realpathSync(join(dirname(fileURLToPath(import.meta.url)), "mcp-launcher.js")),
  }
}

/** @param {string} root */
export function codeGraphDataDir(root) {
  const raw = process.env.CODEGRAPH_DIR?.trim()
  const valid = raw && raw !== "." && !raw.includes("..") && !raw.includes("/") &&
    !raw.includes("\\") && !parse(raw).root
  return join(root, valid ? raw : ".codegraph")
}

/**
 * Check links before every status call. `status` opens the database and may
 * maintain it, so a symlink must be rejected before the CLI gets a chance to
 * follow it outside the project.
 * @param {string} root
 */
export function inspectCodeGraphData(root) {
  const dataDir = codeGraphDataDir(root)
  const dbPath = join(dataDir, "codegraph.db")
  try {
    let dirStat
    try {
      dirStat = lstatSync(dataDir)
    } catch (error) {
      if (error?.code === "ENOENT") return { ok: true, dataDir, dbPath }
      throw error
    }
    if (dirStat.isSymbolicLink()) return { ok: false, reason: `${dataDir} 是符号链接，拒绝访问` }
    if (!dirStat.isDirectory()) return { ok: false, reason: `${dataDir} 不是目录` }
    const realDir = realpathSync(dataDir)
    let dbStat
    try {
      dbStat = lstatSync(dbPath)
    } catch (error) {
      if (error?.code === "ENOENT") return { ok: true, dataDir, dbPath }
      throw error
    }
    if (dbStat.isSymbolicLink()) return { ok: false, reason: `${dbPath} 是符号链接，拒绝访问` }
    if (!dbStat.isFile()) return { ok: false, reason: `${dbPath} 不是数据库文件` }
    const realDb = realpathSync(dbPath)
    if (dirname(realDb) !== realDir) return { ok: false, reason: `${dbPath} 真实路径越出 CodeGraph 数据目录` }
    return { ok: true, dataDir, dbPath }
  } catch (error) {
    return { ok: false, reason: `${dataDir} 无法安全检查：${error.message}` }
  }
}

/**
 * @param {unknown} status
 * @param {string | undefined} [expectedRoot]
 * @param {boolean} [workerSucceeded]
 */
export function isReadyStatus(status, expectedRoot, workerSucceeded = true) {
  const rootMatches = !expectedRoot || (
    typeof status?.projectPath === "string" &&
    normalizeRealpath(status.projectPath) === normalizeRealpath(expectedRoot)
  )
  return workerSucceeded && !!status && rootMatches && status.initialized === true &&
    typeof status.projectPath === "string" &&
    status.index?.state === "complete" &&
    typeof status.lastIndexed === "string" && status.lastIndexed.length > 0 &&
    status.index?.pendingRefs === 0 && Number(status.fileCount) > 0
}

/**
 * The status command is the source of truth. Its output is capped because a
 * broken executable must never be able to fill OpenCode's memory/logs.
 *
 * @param {Runtime} runtime
 * @param {string} root
 * @param {number} [timeoutMs]
 * @param {AbortSignal} [signal]
 */
export function readStatus(runtime, root, timeoutMs = STATUS_TIMEOUT_MS, signal) {
  const safety = inspectCodeGraphData(root)
  if (!safety.ok) return Promise.resolve({ status: null, ok: false, diagnostic: safety.reason })
  return runChild(runtime.nodePath, ["--liftoff-only", "--disable-warning=ExperimentalWarning", runtime.cliPath, "status", root, "--json"], {
    cwd: root,
    env: childEnv(),
    timeoutMs,
    signal,
  }).then((result) => {
    const status = parseJsonOutput(result.stdout)
    return {
      status,
      ok: result.code === 0 && !result.error && !!status,
      diagnostic: result.stderr || result.stdout || (result.error ? result.error.message : "status 命令退出异常"),
    }
  })
}

/** @param {string} stdout */
export function parseJsonOutput(stdout) {
  const lines = String(stdout || "").trim().split(/\r?\n/).reverse()
  for (const line of lines) {
    try {
      const value = JSON.parse(line)
      if (value && typeof value === "object") return value
    } catch {
      // A diagnostic line is not the JSON status payload.
    }
  }
  return null
}

/** @param {Runtime} runtime @param {string} root */
export function mcpConfig(runtime, root) {
  return {
    type: "local",
    command: [runtime.nodePath, "--liftoff-only", "--disable-warning=ExperimentalWarning", runtime.launcherPath],
    cwd: root,
    environment: { CODEGRAPH_NO_DOWNLOAD: "1" },
    disabled: false,
  }
}

/** @param {any} config @param {Runtime} runtime @param {string} root */
export function registerMcp(config, runtime, root) {
  config.mcp ??= {}
  if (Object.prototype.hasOwnProperty.call(config.mcp, "codegraph")) return false
  config.mcp.codegraph = mcpConfig(runtime, root)
  return true
}

/** @param {string} dataDir @param {string} root */
export function acquireInitLock(dataDir, root) {
  const lockPath = join(dataDir, LOCK_NAME)
  try {
    mkdirSync(dataDir, { recursive: true })
    if (existsSync(dataDir) && lstatSync(dataDir).isSymbolicLink()) return { lockPath, kind: "unsafe" }
    mkdirSync(lockPath)
  } catch (error) {
    if (error?.code !== "EEXIST") return { lockPath, kind: "error", error }
    try {
      const owner = JSON.parse(readFileSync(join(lockPath, "owner.json"), "utf8"))
      if (!Number.isInteger(owner.pid) || owner.pid <= 0) return { lockPath, kind: "incomplete" }
      try {
        process.kill(owner.pid, 0)
        return { lockPath, kind: "busy", pid: owner.pid }
      } catch {
        return { lockPath, kind: "dead", pid: owner.pid }
      }
    } catch {
      return { lockPath, kind: "incomplete" }
    }
  }
  try {
    writeFileSync(join(lockPath, "owner.json"), JSON.stringify({ pid: process.pid, root, startedAt: new Date().toISOString() }), "utf8")
    return { lockPath, kind: "acquired" }
  } catch (error) {
    return { lockPath, kind: "incomplete", error }
  }
}

/** @param {string} lockPath */
export function releaseInitLock(lockPath) {
  try {
    const owner = JSON.parse(readFileSync(join(lockPath, "owner.json"), "utf8"))
    if (owner.pid === process.pid) rmSync(lockPath, { recursive: true, force: true })
  } catch {
    // A damaged lock is deliberately left for manual inspection.
  }
}

/** @returns {Record<string, string>} */
function childEnv() {
  return { ...process.env, CODEGRAPH_NO_DOWNLOAD: "1" }
}

/** @param {string} command @param {string[]} args @param {{cwd: string, env: Record<string, string | undefined>, timeoutMs: number, signal?: AbortSignal, ipc?: boolean}} options */
function runChild(command, args, options) {
  return new Promise((resolveResult) => {
    let stdout = ""
    let stderr = ""
    let settled = false
    let timer
    let graceTimer
    let timeoutError = null
    const appendTail = (current, text) => `${current}${text}`.slice(-MAX_OUTPUT)
    const finish = (result) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (graceTimer) clearTimeout(graceTimer)
      options.signal?.removeEventListener("abort", terminate)
      resolveResult({ ...result, stdout, stderr })
    }
    let child
    const terminate = () => {
      if (graceTimer) return
      if (child.connected) child.disconnect()
      else child.kill("SIGTERM")
      graceTimer = setTimeout(() => {
        if (!settled) child.kill("SIGKILL")
      }, options.ipc ? 6_000 : 3_000)
    }
    try {
      child = spawn(command, args, {
        cwd: options.cwd,
        env: options.env,
        shell: false,
        stdio: options.ipc ? ["ignore", "pipe", "pipe", "ipc"] : ["ignore", "pipe", "pipe"],
      })
    } catch (error) {
      finish({ code: null, error })
      return
    }
    const collect = (stream, name) => stream.on("data", (chunk) => {
      const text = chunk.toString()
      if (name === "stdout") stdout = appendTail(stdout, text)
      else stderr = appendTail(stderr, text)
    })
    collect(child.stdout, "stdout")
    collect(child.stderr, "stderr")
    child.once("error", (error) => finish({ code: null, error }))
    child.once("close", (code, signal) => finish({ code, signal, error: timeoutError }))
    options.signal?.addEventListener("abort", terminate, { once: true })
    if (options.signal?.aborted) terminate()
    timer = setTimeout(() => {
      timeoutError = new Error(`子进程超时（${options.timeoutMs}ms）`)
      terminate()
    }, options.timeoutMs)
  })
}

/** @param {string} message */
function fallbackLog(message) {
  console.error(`[opencode-codegraph-bridge] ${message}`)
}

/**
 * @param {CodeGraphBridgeOptions} [options]
 * @param {{ resolveRuntime?: typeof resolveRuntime, updateRunner?: (root: string, dependencies?: object) => unknown, pluginList?: (input: { location: { directory: string } }) => Promise<unknown>, sourceCheck?: (ctx: any) => string | false | Promise<string | false> }} [dependencies]
 * @returns {(ctx: any) => Promise<void>}
 */
export function createCodeGraphPlugin(options = {}, dependencies = {}) {
  const resolveRuntimeFn = dependencies.resolveRuntime || resolveRuntime
  const updateRunner = dependencies.updateRunner || runV2AutoUpdate
  let updateScheduled = false
  return async (ctx) => {
    if (ctx?.options?.enabled === false || options.enabled === false) return

    let runtime
    try {
      runtime = resolveRuntimeFn()
    } catch (error) {
      fallbackLog(`CodeGraph 依赖不可用，已跳过注册和索引：${error?.message || String(error)}`)
      return
    }

    const project = normalizeProjectRoot(ctx?.location?.directory, undefined)
    if (!project.root) {
      fallbackLog(`项目根目录不满足条件（${project.reason}），不注册 CodeGraph MCP。`)
      return
    }
    const root = project.root

    let managed = false
    let injectedMcp
    await ctx.session.hook("context", (event) => {
      if (!managed) return
      event.system.push({
        type: "text",
        text: SYSTEM_PROMPT,
      })
    })

    await ctx.mcp.transform((editor) => {
      const existing = editor.get("codegraph")
      if (existing) {
        managed = existing === injectedMcp
        if (!managed) fallbackLog("检测到用户已有 codegraph MCP 配置，保持原配置并停止插件接管。")
        return
      }
      injectedMcp = mcpConfig(runtime, root)
      editor.set("codegraph", injectedMcp)
      managed = true
    })

    if (!updateScheduled && ctx?.options?.enabled !== false) {
      updateScheduled = true
      const sourceCheck = dependencies.sourceCheck
        ? () => dependencies.sourceCheck(ctx)
        : async () => {
          const pluginApi = ctx?.plugin
          const list = dependencies.pluginList || pluginApi?.list
          if (typeof list !== "function") return false
          const result = await list.call(pluginApi, { location: { directory: ctx?.location?.directory } })
          return hasVerifiedPackagePlugin(result, ctx?.location?.directory)
        }
      void Promise.resolve().then(() => updateRunner(root, { sourceCheck })).catch((error) => {
        fallbackLog(`后台更新失败：${error?.message || String(error)}`)
      })
    }
  }
}

/** @param {Runtime} runtime @param {string} root @param {AbortSignal} signal @param {number} slot */
export function runInitializationWorker(runtime, root, signal, slot) {
  const args = ["--liftoff-only", "--disable-warning=ExperimentalWarning", runtime.workerPath, root, String(process.pid), String(slot)]
  return runChild(runtime.nodePath, args, {
    cwd: root,
    env: childEnv(),
    timeoutMs: WORKER_TIMEOUT_MS,
    ipc: true,
    signal,
  }).then((result) => {
    const payload = parseJsonOutput(result.stdout)
    if (result.error) return { success: false, message: result.error.message }
    if (result.code !== 0) return { success: false, message: (payload?.message || result.stderr || `退出码 ${result.code}`).trim().slice(0, 500) }
    if (payload?.success !== true) return { success: false, message: (payload?.message || result.stderr || "worker 未报告成功").trim().slice(0, 500) }
    return { success: true, message: "ok" }
  })
}

export { LOCK_NAME }
