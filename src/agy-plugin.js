import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { createRequire } from "node:module"
import { createHash } from "node:crypto"
import { homedir } from "node:os"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { compareVersions, ensureSafeDirectory, safeDirectory, safeFile } from "./config-file.js"
import { AGY_RULE } from "./guidance.mjs"

const execute = promisify(execFile)
const source = dirname(fileURLToPath(import.meta.url))
const pkg = createRequire(import.meta.url)("../package.json")
export const PLUGIN_NAME = "codegraph-bridge"
const OWNER = `${pkg.name}:agy-plugin:v1`
const LOCK = ".codegraph-bridge.install.lock"
const json = (value) => `${JSON.stringify(value, null, 2)}\n`
const digest = (value) => createHash("sha256").update(value).digest("hex")
const pinned = () => `${pkg.name}@${pkg.version}`
const repository = typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url
const repositoryUrl = typeof repository === "string" ? repository.replace(/^git\+/, "") : undefined

const SKILL = `---
name: codegraph-exploration
description: Explore repository structure, locate symbols, trace callers and dependencies using available CodeGraph tools. Use when a task needs structural understanding of code in a workspace.
---

Use \`codegraph_explore\` first for structural code questions (architecture, symbol lookup, call paths, pre-edit blast radius). It returns verbatim, line-numbered source grouped by file plus callers, callees, and blast radius in one call.

The CodeGraph server is shared across workspaces: always pass \`projectPath\` as the absolute Git root of the current workspace (or the project the user named), and pass \`maxFiles: 3\` or \`4\` with focused names so Antigravity does not truncate the returned source blocks. Follow the tool instructions and use the returned context for targeted file reads.

Initial indexing and incremental sync run automatically in the background (session start, cold-start query, and post-edit sync). Tool availability alone does not mean the index is ready: if a tool reports that initialization is still in progress, continue with permitted file reads and searches and retry CodeGraph later in the same session. If the project is genuinely unindexed, results are insufficient or stale, or you need non-indexed files (Markdown, JSON, configs), fall back to permitted file reads and searches. When multiple CodeGraph servers are available, use one consistently. Never claim that indexing succeeded without checking the tool result.`

/** Files of the self-contained Antigravity plugin. */
export async function pluginFiles() {
  const bootstrap = await readFile(join(source, "agy-bootstrap.mjs"), "utf8")
  const files = {
    "plugin.json": json({
      name: PLUGIN_NAME, displayName: "CodeGraph Bridge", version: pkg.version,
      description: "CodeGraph structural exploration, background indexing and session guidance.",
      homepage: pkg.homepage, repository: repositoryUrl,
    }),
    "mcp_config.json": json({ mcpServers: { codegraph: {
      command: "node", args: ["${PLUGIN_ROOT}/scripts/mcp-bootstrap.mjs"],
      env: { CODEGRAPH_NO_DOWNLOAD: "1" }, timeoutSeconds: 180,
      tools: { codegraph_explore: { eager: true } },
    } } }),
    "hooks.json": json({ [PLUGIN_NAME]: {
      SessionStart: [{ type: "command", command: "node ./scripts/agy-hook.mjs", timeout: 10 }],
      PostToolUse: [{
        matcher: "edit_file|write_file|replace_file_content|multi_replace_file_content|write_to_file",
        hooks: [{ type: "command", command: "node ./scripts/agy-hook.mjs", timeout: 10 }],
      }],
    } }),
    "rules/AGENTS.md": AGY_RULE,
    "skills/codegraph-exploration/SKILL.md": SKILL,
    "scripts/agy-bootstrap.mjs": bootstrap,
    "scripts/mcp-bootstrap.mjs": `import { runNpxBridge } from "./agy-bootstrap.mjs"\nprocess.exitCode = await runNpxBridge(${JSON.stringify(pinned())}, ["mcp", "--host", "agy"])\n`,
    "scripts/init-bootstrap.mjs": `import { runNpxBridge } from "./agy-bootstrap.mjs"\nconst project = process.argv[2]\nprocess.exitCode = project ? await runNpxBridge(${JSON.stringify(pinned())}, ["init", "--host", "agy", "--project", project], { stdio: "ignore" }) : 1\n`,
  }
  for (const name of ["agy-hook.mjs", "project.mjs", "guidance.mjs"]) files[`scripts/${name}`] = await readFile(join(source, name), "utf8")
  return files
}

async function exists(path) {
  try { await lstat(path); return true } catch (error) { if (error.code === "ENOENT") return false; throw error }
}

/** Write a complete bundle plus its ownership marker and hash inventory. */
export async function writeBundle(root, files) {
  for (const [name, content] of Object.entries(files)) {
    const path = join(root, name)
    if (!await ensureSafeDirectory(dirname(path))) throw new Error(`Unsafe plugin directory: ${path}`)
    await writeFile(path, content, { flag: "wx", mode: 0o600 })
  }
  await writeFile(join(root, ".bridge-owner.json"), json({ owner: OWNER }), { flag: "wx", mode: 0o600 })
  await writeFile(join(root, ".bridge-files.json"), json(Object.fromEntries(Object.entries(files).map(([name, text]) => [name, digest(text)]))), { flag: "wx", mode: 0o600 })
}

/** Verify the installed bundle is owned by this bridge and byte-identical to `expectedFiles` when given. */
export async function verifyBundle(root, expectedFiles) {
  if (!await safeDirectory(root) || !await safeFile(join(root, ".bridge-owner.json"))) throw new Error(`Unsafe owned plugin: ${root}`)
  if (JSON.parse(await readFile(join(root, ".bridge-owner.json"), "utf8")).owner !== OWNER) throw new Error(`Plugin directory is not owned by this bridge: ${root}`)
  if (!await safeFile(join(root, ".bridge-files.json"))) throw new Error(`Unsafe plugin inventory: ${root}`)
  const hashes = JSON.parse(await readFile(join(root, ".bridge-files.json"), "utf8"))
  const expectedNames = Object.keys(expectedFiles || await pluginFiles()).sort()
  if (JSON.stringify(Object.keys(hashes).sort()) !== JSON.stringify(expectedNames)) throw new Error(`Invalid plugin inventory: ${root}`)
  for (const [name, hash] of Object.entries(hashes)) {
    const path = join(root, name)
    if (!await safeFile(path) || digest(await readFile(path)) !== hash || (expectedFiles && digest(expectedFiles[name]) !== hash)) throw new Error(`Owned plugin was modified: ${path}`)
  }
}

/** Export a self-contained Antigravity plugin directory without installing it. */
export async function packageAgy(output) {
  if (!output) throw new Error("--output is required.")
  const target = resolve(output)
  const parent = await ensureSafeDirectory(dirname(target))
  if (!parent) throw new Error("Unsafe output parent directory.")
  if (await exists(target) && (!await safeDirectory(target) || (await readdir(target)).length)) throw new Error("Output must be absent or an empty safe directory.")
  const staging = await mkdtemp(join(parent, ".codegraph-agy-package-"))
  try {
    await writeBundle(staging, await pluginFiles())
    await rename(staging, target)
    return target
  } finally { await rm(staging, { recursive: true, force: true }) }
}

async function command(binary, args, env) {
  try {
    return (await execute(binary, args, { env, timeout: 60_000, maxBuffer: 4 * 1024 * 1024, shell: false })).stdout.trim()
  } catch (error) { throw new Error(`${binary} ${args.join(" ")} failed: ${String(error.stderr || error.message).trim()}`) }
}

/** All Antigravity configuration mutations go through its supported CLI. */
export async function installAgy(options = {}) {
  const env = options.env || process.env
  const invoke = options.command || command
  const agy = options.agy || "agy"
  const home = env.HOME || (process.platform === "win32" ? env.USERPROFILE : undefined) || homedir()
  if (!isAbsolute(home)) throw new Error("HOME must be an absolute path.")
  if (!await safeDirectory(home) && !await ensureSafeDirectory(home)) throw new Error("Unsafe HOME directory.")
  for (const binary of [agy, "node", "npm", "git"]) await invoke(binary, ["--version"], env)
  const configDir = join(home, ".gemini", "config")
  const target = join(configDir, "plugins", PLUGIN_NAME)
  const query = async () => JSON.parse(await invoke(agy, ["plugin", "list", "--json"], env))
  const inspect = async () => {
    const list = await query()
    if (!Array.isArray(list)) throw new Error("Unsupported Antigravity plugin list response; upgrade agy.")
    const matches = list.filter((entry) => entry?.name === PLUGIN_NAME || (typeof entry?.path === "string" && resolve(entry.path) === target))
    if (matches.length > 1) throw new Error(`Multiple ${PLUGIN_NAME} plugins are installed.`)
    const existing = matches[0]
    if (existing) {
      if (resolve(existing.path) !== target) throw new Error(`Existing ${PLUGIN_NAME} plugin has a different path.`)
      const comparison = compareVersions(existing.version, pkg.version)
      if (comparison === null) throw new Error("Existing plugin version is unsupported.")
      await verifyBundle(target, comparison === 0 ? await pluginFiles() : undefined)
      if (existing.enabled !== true || comparison >= 0) return { changed: false, disabled: existing.enabled !== true, version: existing.version, path: target }
    } else if (await exists(target)) {
      // Present on disk but not registered: only replace a bundle this bridge owns.
      await verifyBundle(target)
    }
    return null
  }
  const unchanged = await inspect()
  if (unchanged) return unchanged
  if (!await ensureSafeDirectory(configDir)) throw new Error("Unsafe Antigravity config directory.")
  const lock = join(configDir, LOCK)
  try { await mkdir(lock) } catch { throw new Error("Antigravity bridge installation is busy; retry after the other installer finishes.") }
  let staging
  try {
    // Another invocation may have completed or disabled the plugin after our
    // lock-free snapshot. Recheck before any mutation.
    const refreshed = await inspect()
    if (refreshed) return refreshed
    staging = await mkdtemp(join(configDir, ".codegraph-bridge.stage-"))
    const files = await pluginFiles()
    await writeBundle(staging, files)
    await invoke(agy, ["plugin", "validate", "--strict", "--json", staging], env)
    await invoke(agy, ["plugin", "install", staging], env)
    const installed = (await query()).find((entry) => entry.name === PLUGIN_NAME)
    if (!installed || installed.version !== pkg.version || installed.enabled !== true || resolve(installed.path) !== target) throw new Error("Antigravity did not confirm the expected enabled plugin version and path.")
    await verifyBundle(target, files)
    return { changed: true, disabled: false, version: pkg.version, path: target }
  } finally {
    if (staging) await rm(staging, { recursive: true, force: true })
    await rm(lock, { recursive: true, force: true })
  }
}
