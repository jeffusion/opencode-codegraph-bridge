import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { resolveGitProjectRoot } from "./project.mjs"
import { inspectCodeGraphData, isReadyStatus, readStatus, resolveRuntime } from "./internal.js"

const LAUNCHER = join(dirname(fileURLToPath(import.meta.url)), "agy-mcp-launcher.js")

function report(stderr, message) {
  stderr.write(`[opencode-codegraph-bridge] ${message}\n`)
}

/** @param {string} root */
function safeProject(root) {
  const project = resolveGitProjectRoot(root, "Antigravity")
  if (!project.root) throw new Error(project.reason)
  const safety = inspectCodeGraphData(project.root)
  if (!safety.ok) throw new Error(safety.reason)
  return { ...project, safety }
}

/**
 * Antigravity hosts launch the plugin MCP with the plugin directory as cwd, so
 * the project is passed explicitly. Without --project the process keeps the
 * caller's cwd, and only adopts it as a default project when it already is a
 * safe Git root; otherwise it stays in global multi-project mode and every tool
 * call selects its project through the `projectPath` argument.
 *
 * @param {{ project?: string, env?: NodeJS.ProcessEnv, stdin?: NodeJS.ReadableStream, stdout?: NodeJS.WritableStream, stderr?: NodeJS.WritableStream }} [options]
 */
export async function runAgyMcp(options = {}) {
  let cwd = process.cwd()
  let explicit
  if (options.project) {
    explicit = safeProject(options.project)
    cwd = explicit.root
  } else {
    const candidate = resolveGitProjectRoot(process.cwd(), "Antigravity")
    if (candidate.root && inspectCodeGraphData(candidate.root).ok) {
      explicit = { root: candidate.root }
      cwd = candidate.root
    }
  }
  const runtime = resolveRuntime()
  const input = options.stdin || process.stdin
  const output = options.stdout || process.stdout
  const diagnostic = options.stderr || process.stderr
  return new Promise((resolveResult, reject) => {
    const child = spawn(runtime.nodePath, ["--liftoff-only", "--disable-warning=ExperimentalWarning", LAUNCHER], {
      cwd,
      env: {
        ...process.env, ...options.env, CODEGRAPH_NO_DOWNLOAD: "1",
        ...(explicit ? { CODEGRAPH_BRIDGE_PROJECT: explicit.root } : {}),
      },
      shell: false, detached: process.platform !== "win32", stdio: ["pipe", "pipe", "pipe"],
    })
    let stopping = false
    let stopCode
    let timer
    const kill = (signal) => {
      try {
        if (process.platform === "win32") child.kill(signal)
        else process.kill(-child.pid, signal)
      } catch { /* The owned process group may already have exited. */ }
    }
    const stop = (signal = "SIGTERM", code = 0) => {
      if (stopping) return
      stopping = true
      stopCode = code
      input.unpipe(child.stdin)
      child.stdin.end()
      // Windows signals terminate immediately. Let EOF drain the launcher's worker first.
      if (process.platform !== "win32") kill(signal)
      timer = setTimeout(() => kill("SIGKILL"), 8_000)
    }
    const onTerm = () => stop("SIGTERM", 143)
    const onInt = () => stop("SIGINT", 130)
    const onEnd = () => stop()
    const onOutputError = () => stop()
    process.on("SIGTERM", onTerm)
    process.on("SIGINT", onInt)
    input.once("end", onEnd)
    input.once("error", onEnd)
    output.once("error", onOutputError)
    child.stdin.on("error", () => {})
    child.stdout.pipe(output, { end: false })
    child.stderr.pipe(diagnostic, { end: false })
    input.pipe(child.stdin)
    if (input.readableEnded) stop()
    const cleanup = async () => {
      kill("SIGTERM")
      const deadline = Date.now() + 8_000
      if (process.platform !== "win32" && child.pid) {
        while (Date.now() < deadline) {
          try { process.kill(-child.pid, 0) } catch { break }
          await new Promise((done) => setTimeout(done, 50))
        }
        kill("SIGKILL")
      }
      clearTimeout(timer)
      input.unpipe(child.stdin)
      input.removeListener("end", onEnd)
      input.removeListener("error", onEnd)
      output.removeListener("error", onOutputError)
      process.removeListener("SIGTERM", onTerm)
      process.removeListener("SIGINT", onInt)
      input.pause()
    }
    child.once("error", async (error) => { await cleanup(); reject(error) })
    child.once("close", async (code, signal) => { await cleanup(); resolveResult(stopCode ?? code ?? (signal === "SIGINT" ? 130 : 143)) })
  })
}

/**
 * Background work the session hook schedules: create the initial index for a
 * project that has none, or run an incremental `codegraph sync` when a healthy
 * index already exists. Never repairs, deletes or rebuilds an unhealthy index.
 *
 * @param {{ project?: string, env?: NodeJS.ProcessEnv, stderr?: { write: (text: string) => unknown }, runtime?: ReturnType<typeof resolveRuntime> }} [options]
 */
export async function runAgyInit(options = {}) {
  const stderr = options.stderr || process.stderr
  if (!options.project) {
    report(stderr, "init 需要通过 --project 指定项目目录。")
    return 1
  }
  let project
  try {
    project = safeProject(options.project)
  } catch (error) {
    report(stderr, error instanceof Error ? error.message : String(error))
    return 1
  }
  const runtime = options.runtime || resolveRuntime()
  const root = project.root
  if (existsSync(project.safety.dbPath)) {
    const current = await readStatus(runtime, root)
    if (!current.ok || !isReadyStatus(current.status, root, true)) {
      report(stderr, `已有数据库但索引未达到可用条件：${project.safety.dbPath}；请手动运行 CodeGraph 修复命令，不会删除或重建。`)
      return 1
    }
    return runSync(runtime, root, options.env, stderr)
  }
  return runInitLauncher(runtime, root, options.env, stderr)
}

/** @param {ReturnType<typeof resolveRuntime>} runtime @param {string} root @param {NodeJS.ProcessEnv | undefined} env @param {{ write: (text: string) => unknown }} stderr */
async function runInitLauncher(runtime, root, env, stderr) {
  return new Promise((resolveResult) => {
    const child = spawn(runtime.nodePath, ["--liftoff-only", "--disable-warning=ExperimentalWarning", LAUNCHER], {
      cwd: root,
      env: {
        ...process.env, ...env, CODEGRAPH_NO_DOWNLOAD: "1",
        CODEGRAPH_BRIDGE_ACTION: "init", CODEGRAPH_BRIDGE_PROJECT: root,
      },
      shell: false, stdio: ["ignore", "ignore", "pipe"],
    })
    let settled = false
    const forward = (signal) => { try { child.kill(signal) } catch { /* already exited */ } }
    const onTerm = () => forward("SIGTERM")
    const onInt = () => forward("SIGINT")
    const done = (code) => {
      if (settled) return
      settled = true
      process.removeListener("SIGTERM", onTerm)
      process.removeListener("SIGINT", onInt)
      resolveResult(code === 0 ? 0 : 1)
    }
    child.stderr.on("data", (chunk) => { stderr.write(chunk) })
    child.once("error", () => done(-1))
    child.once("close", (code) => done(code))
    process.on("SIGTERM", onTerm)
    process.on("SIGINT", onInt)
  })
}

/** @param {ReturnType<typeof resolveRuntime>} runtime @param {string} root @param {NodeJS.ProcessEnv | undefined} env @param {{ write: (text: string) => unknown }} stderr */
async function runSync(runtime, root, env, stderr) {
  return new Promise((resolveResult) => {
    const child = spawn(runtime.nodePath, ["--liftoff-only", "--disable-warning=ExperimentalWarning", runtime.cliPath, "sync", root], {
      cwd: root, env: { ...process.env, ...env, CODEGRAPH_NO_DOWNLOAD: "1" }, shell: false, stdio: ["ignore", "pipe", "pipe"],
    })
    let output = ""
    let settled = false
    const timer = setTimeout(() => { child.kill("SIGTERM") }, 60_000)
    const done = (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (code !== 0) report(stderr, `增量同步失败（退出码 ${code}）：${output.trim().slice(0, 500)}`)
      resolveResult(code === 0 ? 0 : 1)
    }
    child.stdout.on("data", (chunk) => { output = (output + chunk).slice(-4_000) })
    child.stderr.on("data", (chunk) => { output = (output + chunk).slice(-4_000) })
    child.once("error", () => done(-1))
    child.once("close", (code) => done(code))
  })
}
