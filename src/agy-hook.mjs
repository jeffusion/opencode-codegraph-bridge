import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, isAbsolute, join, parse, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { realpathSync } from "node:fs"
import { resolveGitProjectRoot } from "./project.mjs"
import { buildAgyPrompt } from "./guidance.mjs"

const INIT_LOCK = ".opencode-codegraph-auto.init.lock"
const MAX_ROOTS = 5
export const SYNC_THROTTLE_MS = 20_000
export const POST_TOOL_MATCHER = "edit_file|write_file|replace_file_content|multi_replace_file_content|write_to_file"

/** @param {unknown} value */
function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : null
}

function dataDirFor(root) {
  const raw = process.env.CODEGRAPH_DIR?.trim()
  const valid = raw && raw !== "." && !raw.includes("..") && !raw.includes("/") && !raw.includes("\\") && !parse(raw).root
  return join(root, valid ? raw : ".codegraph")
}

function hasLiveInitLock(dataDir) {
  try {
    const owner = JSON.parse(readFileSync(join(dataDir, INIT_LOCK, "owner.json"), "utf8"))
    if (!Number.isInteger(owner.pid) || owner.pid <= 0) return false
    try {
      process.kill(owner.pid, 0)
      return true
    } catch (error) {
      return error?.code === "EPERM"
    }
  } catch {
    // No readable owner: not a live lock, continue with the data checks.
    return false
  }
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
  const dataDir = dataDirFor(root)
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
    if (hasLiveInitLock(dataDir)) return false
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

/**
 * Whether an incremental `codegraph sync` may run for this root. Unlike the
 * initial index, post-edit sync only runs against an already published database.
 * @param {string} root
 */
export function canScheduleSync(root) {
  const dataDir = dataDirFor(root)
  const dbPath = join(dataDir, "codegraph.db")
  try {
    const dataStat = lstatSync(dataDir)
    if (dataStat.isSymbolicLink() || !dataStat.isDirectory()) return false
    if (hasLiveInitLock(dataDir)) return false
    const dbStat = lstatSync(dbPath)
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

const IGNORED_TOP = [".git", ".codegraph", ".gemini", "node_modules"]

function withinIgnored(root, filePath) {
  const rel = relative(root, filePath)
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return true
  const top = rel.split(/[\\/]/)[0]
  return IGNORED_TOP.includes(top)
}

/** Resolve the safe Git root touched by a PostToolUse edit payload. @param {unknown} event */
export function extractEditedRoot(event) {
  const payload = object(event)
  if (!payload || payload.hookEventName !== "PostToolUse" || payload.error) return null
  const args = object(payload.toolCall?.args) || {}
  const cwd = typeof payload.cwd === "string" && payload.cwd ? payload.cwd : null
  let candidate
  for (const key of ["Path", "path", "TargetFile", "targetFile", "filePath"]) {
    if (typeof args[key] === "string" && args[key]) { candidate = args[key]; break }
  }
  if (candidate) {
    const filePath = isAbsolute(candidate) ? candidate : cwd ? resolve(cwd, candidate) : null
    if (!filePath) return null
    const { root } = resolveGitProjectRoot(dirname(filePath), "Antigravity")
    if (!root || withinIgnored(root, filePath)) return null
    return root
  }
  const fallback = cwd || (Array.isArray(payload.workspacePaths) ? payload.workspacePaths[0] : null)
  if (typeof fallback !== "string" || !fallback) return null
  return resolveGitProjectRoot(fallback, "Antigravity").root
}

function stampDirFor(options = {}) {
  if (typeof options.stampDir === "string" && options.stampDir) return options.stampDir
  if (typeof process.env.PLUGIN_DATA === "string" && isAbsolute(process.env.PLUGIN_DATA)) return join(process.env.PLUGIN_DATA, "sync-stamps")
  return join(tmpdir(), "codegraph-agy-sync")
}

/** Whether repeated edits within the throttle window should skip a sync.
 * @param {string} root
 * @param {{ stampDir?: string, now?: number, syncThrottleMs?: number }} [options]
 */
export function isSyncThrottled(root, options = {}) {
  const throttleMs = Number.isFinite(options.syncThrottleMs) ? options.syncThrottleMs : SYNC_THROTTLE_MS
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  const dir = stampDirFor(options)
  const file = join(dir, `sync-${createHash("sha256").update(root).digest("hex").slice(0, 16)}.stamp`)
  try {
    const dirStat = lstatSync(dir, { throwIfNoEntry: false })
    if (dirStat && (dirStat.isSymbolicLink() || !dirStat.isDirectory())) return true
    if (!dirStat) mkdirSync(dir, { recursive: true, mode: 0o700 })
    try {
      const fileStat = lstatSync(file)
      if (fileStat.isSymbolicLink() || !fileStat.isFile()) return true
      if (now - fileStat.mtimeMs < throttleMs) return true
      // Refresh the timestamp so repeated edits stay within one window.
      const stamp = new Date(now)
      utimesSync(file, stamp, stamp)
      return false
    } catch (error) {
      if (error?.code !== "ENOENT") return true
    }
    writeFileSync(file, "", { mode: 0o600 })
    return false
  } catch {
    return true
  }
}

/**
 * Antigravity hook contract: strict protojson on stdout. `SessionStart` injects
 * guidance (only `injectSteps` with nested `systemMessage`); `PostToolUse`
 * schedules throttled background sync for edits and always returns `{}`.
 * @param {unknown} event
 * @param {{ scheduleInit?: boolean, spawnInit?: (root: string) => unknown, stampDir?: string, now?: number, syncThrottleMs?: number }} [options]
 */
export function contextForEvent(event, options = {}) {
  const payload = object(event)
  if (!payload) return {}
  if (payload.hookEventName === "PostToolUse") {
    if (options.scheduleInit !== false && process.env.CODEGRAPH_BRIDGE_DISABLE_HOOK_INIT !== "1") {
      const root = extractEditedRoot(payload)
      if (root && canScheduleSync(root) && !isSyncThrottled(root, options)) {
        const spawnInit = options.spawnInit || defaultSpawnInit
        try { spawnInit(root) } catch { /* A sync failure must never block the edit. */ }
      }
    }
    return {}
  }
  const roots = extractProjectRoots(payload)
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

/** @param {NodeJS.ReadableStream} input @param {{ write: (text: string) => unknown }} output @param {{ scheduleInit?: boolean, spawnInit?: (root: string) => unknown, stampDir?: string, now?: number, syncThrottleMs?: number }} [options] */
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
