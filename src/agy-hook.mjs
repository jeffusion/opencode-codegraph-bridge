import { spawn } from "node:child_process"
import { existsSync, lstatSync, readFileSync } from "node:fs"
import { dirname, join, parse } from "node:path"
import { fileURLToPath } from "node:url"
import { realpathSync } from "node:fs"
import { resolveGitProjectRoot } from "./project.mjs"
import { buildAgyPrompt } from "./guidance.mjs"

const INIT_LOCK = ".opencode-codegraph-auto.init.lock"
const MAX_ROOTS = 5

/** @param {unknown} value */
function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : null
}

/** Workspace Git roots from a SessionStart payload, in first-seen order. @param {unknown} event */
export function extractProjectRoots(event) {
  const payload = object(event)
  if (!payload || (payload.hookEventName !== undefined && payload.hookEventName !== "SessionStart")) return []
  const candidates = [payload.cwd, ...(Array.isArray(payload.workspacePaths) ? payload.workspacePaths : [])]
  const roots = []
  for (const candidate of candidates) {
    if (typeof candidate !== "string" || !candidate) continue
    const { root } = resolveGitProjectRoot(candidate, "Antigravity")
    if (root && !roots.includes(root)) roots.push(root)
    if (roots.length >= MAX_ROOTS) break
  }
  return roots
}

/** Whether a background init/sync may be scheduled for this root. @param {string} root */
export function canScheduleInit(root) {
  const raw = process.env.CODEGRAPH_DIR?.trim()
  const valid = raw && raw !== "." && !raw.includes("..") && !raw.includes("/") && !raw.includes("\\") && !parse(raw).root
  const dataDir = join(root, valid ? raw : ".codegraph")
  const dbPath = join(dataDir, "codegraph.db")
  try {
    let dataStat
    try {
      dataStat = lstatSync(dataDir)
    } catch (error) {
      if (error?.code === "ENOENT") return true
      throw error
    }
    if (dataStat.isSymbolicLink() || !dataStat.isDirectory()) return false
    // A live initialization lock means another worker already owns this project.
    try {
      const owner = JSON.parse(readFileSync(join(dataDir, INIT_LOCK, "owner.json"), "utf8"))
      if (!Number.isInteger(owner.pid) || owner.pid <= 0) return false
      try {
        process.kill(owner.pid, 0)
        return false
      } catch (error) {
        if (error?.code === "EPERM") return false
      }
    } catch {
      // No readable owner: not a live lock, continue with the data checks.
    }
    let dbStat
    try {
      dbStat = lstatSync(dbPath)
    } catch (error) {
      if (error?.code === "ENOENT") return true
      throw error
    }
    if (dbStat.isSymbolicLink() || !dbStat.isFile()) return false
  } catch {
    return false
  }
  return true
}

/** @param {string} root */
export function defaultSpawnInit(root) {
  const script = join(dirname(fileURLToPath(import.meta.url)), "init-bootstrap.mjs")
  try {
    const child = spawn(process.execPath, [script, root], { cwd: root, env: process.env, detached: true, stdio: "ignore", shell: false })
    child.unref()
    child.once("error", () => {})
    return true
  } catch {
    return false
  }
}

/**
 * Antigravity SessionStart hook contract: strict protojson on stdout, only
 * `injectSteps` with a nested `systemMessage` object.
 * @param {unknown} event
 * @param {{ scheduleInit?: boolean, spawnInit?: (root: string) => unknown }} [options]
 */
export function contextForEvent(event, options = {}) {
  const roots = extractProjectRoots(event)
  if (!roots.length) return {}
  if (options.scheduleInit !== false && process.env.CODEGRAPH_BRIDGE_DISABLE_HOOK_INIT !== "1") {
    const spawnInit = options.spawnInit || defaultSpawnInit
    for (const root of roots) {
      if (canScheduleInit(root)) {
        try { spawnInit(root) } catch { /* Guidance must never block a session. */ }
      }
    }
  }
  return { injectSteps: [{ systemMessage: { systemMessage: buildAgyPrompt(roots) } }] }
}

/** @param {NodeJS.ReadableStream} input @param {{ write: (text: string) => unknown }} output @param {{ scheduleInit?: boolean, spawnInit?: (root: string) => unknown }} [options] */
export async function runHook(input = process.stdin, output = process.stdout, options = {}) {
  let text = ""
  for await (const chunk of input) {
    text += chunk
    if (Buffer.byteLength(text) > 64 * 1024) { output.write("{}\n"); return }
  }
  let result = {}
  try { result = contextForEvent(JSON.parse(text), options) } catch { /* Invalid input adds no context. */ }
  output.write(`${JSON.stringify(result)}\n`)
}

try {
  if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
    // A broken host input stream must not hold up a session indefinitely.
    const timer = setTimeout(() => { process.stdout.write("{}\n"); process.exit(0) }, 4_500)
    runHook().catch(() => process.stdout.write("{}\n")).finally(() => clearTimeout(timer))
  }
} catch { /* Importing the hook never runs it. */ }
