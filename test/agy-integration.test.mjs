// Linux integration: the global multi-project MCP answers immediately from a
// non-Git cwd, serves a repository once its index exists, and sees symbols
// added by `init --host agy` (codegraph sync) without a restart. The real agy
// CLI is exercised in an isolated HOME; the user's ~/.gemini is never touched.
import test from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { execFile, execFileSync, spawn } from "node:child_process"
import { promisify } from "node:util"
import { chmod, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createRequire } from "node:module"
import { installAgy, packageAgy, PLUGIN_NAME } from "../src/agy-plugin.js"
import { isReadyStatus, LOCK_NAME, readStatus, resolveRuntime } from "../src/internal.js"
import { absent, descendants, fixture, gone, initialize, repository, rpc, until } from "./codex-test-support.mjs"

const execute = promisify(execFile)
const runtime = resolveRuntime()
const cli = resolve("src/cli.js")
const pkg = createRequire(import.meta.url)("../package.json")
const linux = process.platform !== "linux" ? "requires Linux /proc" : false
const hash = (data) => createHash("sha256").update(data).digest("hex")
function start(cwd, project) {
  const env = { ...process.env, CODEGRAPH_NO_DOWNLOAD: "1", CODEGRAPH_NO_DAEMON: "1", CODEGRAPH_BRIDGE_DISABLE_HOOK_INIT: "1" }
  delete env.CODEGRAPH_DIR
  delete env.CODEGRAPH_BRIDGE_PROJECT
  const args = [cli, "mcp", "--host", "agy", ...(project ? ["--project", project] : [])]
  return rpc(process.execPath, args, { cwd, env })
}
async function ready(root, client) {
  let last
  try {
    await until(async () => {
      const status = await readStatus(runtime, root, 10_000)
      last = status
      return status.ok && isReadyStatus(status.status, root)
    }, "background index did not reach ready", 180_000)
  } catch (error) {
    throw new Error(`${error.message}; last status=${JSON.stringify(last)}; stderr=${client?.diagnostics() || "unavailable"}`)
  }
}
async function explore(client, query, projectPath) {
  const result = await client.request("tools/call", { name: "codegraph_explore", arguments: { query, projectPath } })
  return { ...result, text: (result.content || []).map((item) => item.text || "").join("\n") }
}
async function shutdown(client, mode, owned, root) {
  if (mode === "EOF") client.child.stdin.end()
  else process.kill(client.child.pid, mode)
  await until(() => client.child.exitCode !== null || client.child.signalCode !== null, `${mode} did not stop leader`, 20_000)
  const exit = await client.closed
  assert.equal(exit.code, mode === "EOF" ? 0 : mode === "SIGTERM" ? 143 : 130)
  await until(() => gone(owned), `${mode} left a running owned process`, 12_000)
  if (root) await until(() => absent(join(root, ".codegraph", LOCK_NAME)), `${mode} left initialization lock`, 12_000)
}

test("全局多项目 MCP：非 Git 目录即时就绪，projectPath 跨项目服务，init/sync 无需重启", { skip: linux, timeout: 300_000 }, async () => fixture(async (tmp) => {
  const plain = join(tmp, "not a repo")
  await mkdir(plain)
  const root = await repository(join(tmp, "repo"))
  const client = start(plain)
  try {
    await initialize(client, plain)
    // Cold-start query on a non-indexed project: the gate holds the request,
    // schedules background indexing, and returns a retryable message.
    const before = await explore(client, "CodexBridgeInitialSymbol", root)
    assert.notEqual(before.isError, true)
    assert.ok(!before.text.includes("CODEX_BEFORE_65C1"))
    assert.match(before.text, /still initializing/)
    assert.match(before.text, /retry CodeGraph later in this session/)
    // Background indexing (started by the gate) publishes the index; the same
    // MCP connection then serves real results without restarting.
    await ready(root, client)
    const indexed = await explore(client, "CodexBridgeInitialSymbol", root)
    assert.notEqual(indexed.isError, true)
    assert.ok(indexed.text.includes("sample.js") && indexed.text.includes("CODEX_BEFORE_65C1"), indexed.text.slice(0, 400))
    // Incremental sync from an explicit init keeps the same connection fresh.
    await writeFile(join(root, "sample.js"), 'export function AgyBridgeSyncedSymbol() { return "AGY_SYNCED_94F2" }\n', { flag: "a" })
    const init = await execute(process.execPath, [cli, "init", "--host", "agy", "--project", root], { cwd: plain, env: { ...process.env, CODEGRAPH_NO_DOWNLOAD: "1" }, timeout: 120_000 })
    assert.equal(init.stdout.trim(), "")
    const synced = await explore(client, "AgyBridgeSyncedSymbol", root)
    assert.ok(synced.text.includes("sample.js") && synced.text.includes("AGY_SYNCED_94F2"), synced.text.slice(0, 400))
    // Unsafe data directory (symlink) is reported, not followed or crashed.
    const badRepo = await repository(join(tmp, "bad-repo"))
    const outside = join(tmp, "outside-data")
    await mkdir(outside)
    const { symlink } = await import("node:fs/promises")
    await symlink(outside, join(badRepo, ".codegraph"))
    const bad = await explore(client, "CodexBridgeInitialSymbol", badRepo)
    assert.notEqual(bad.isError, true)
    assert.match(bad.text, /automatic initialization failed/)
    assert.match(bad.text, /符号链接|symlink/)
    const owned = (await descendants(client.child.pid)).map((row) => row.pid)
    assert.ok(owned.length >= 2, "must observe real launcher")
    await shutdown(client, "EOF", owned, root)
  } finally { await client.cleanup() }
}))

for (const mode of ["SIGTERM", "SIGINT"]) test(`全局多项目 MCP：${mode} 只发给 leader，launcher 自动清理`, { skip: linux, timeout: 60_000 }, async () => fixture(async (tmp) => {
  const plain = join(tmp, "plain")
  await mkdir(plain)
  const client = start(plain)
  try {
    await initialize(client, plain)
    await until(async () => (await descendants(client.child.pid)).length >= 2, "no launcher observed", 15_000)
    const owned = (await descendants(client.child.pid)).map((row) => row.pid)
    await shutdown(client, mode, owned)
  } finally { await client.cleanup() }
}))

test("显式 --project 模式：后台初始化、explore、live watcher 与 EOF 清理", { skip: linux, timeout: 240_000 }, async () => fixture(async (tmp) => {
  const root = await repository(join(tmp, "repo"))
  const client = start(root, root)
  try {
    await initialize(client, root)
    await ready(root, client)
    const result = await explore(client, "CodexBridgeInitialSymbol")
    assert.notEqual(result.isError, true)
    assert.ok(result.text.includes("sample.js") && result.text.includes("CODEX_BEFORE_65C1"))
    await writeFile(join(root, "sample.js"), 'export function AgyBridgeWatcherSymbol() { return "AGY_AFTER_7B3E" }\n', { flag: "a" })
    await until(async () => {
      const watched = await explore(client, "AgyBridgeWatcherSymbol")
      return watched.text.includes("sample.js") && watched.text.includes("AGY_AFTER_7B3E")
    }, "watcher did not expose changed source")
    const owned = (await descendants(client.child.pid)).map((row) => row.pid)
    assert.ok(owned.length >= 2, "must observe real launcher")
    await shutdown(client, "EOF", owned, root)
  } finally { await client.cleanup() }
}))

test("SessionStart 生成的 hook：无 .codegraph 新仓库无需 MCP 查询即可完成后台预索引", { skip: linux, timeout: 240_000 }, async () => fixture(async (tmp) => {
  const root = await repository(join(tmp, "cold-repo"))
  assert.equal(await absent(join(root, ".codegraph")), true)
  const bundle = await packageAgy(join(tmp, "plugin"))
  const hooks = JSON.parse(await readFile(join(bundle, "hooks.json"), "utf8"))
  assert.equal(hooks[PLUGIN_NAME].SessionStart[0].command, "node ./scripts/agy-hook.mjs")
  // Offline npx shim: run the real generated init-bootstrap/agy-bootstrap chain
  // against this checkout while capturing what `stdio: "ignore"` would drop.
  const bin = join(tmp, "bin")
  const shim = join(tmp, "npx-shim.mjs")
  const logFile = join(tmp, "npx.log")
  const doneFile = join(tmp, "npx.done")
  await mkdir(bin)
  await writeFile(shim, `import { spawn } from "node:child_process"
import { writeFileSync } from "node:fs"
const args = process.argv.slice(2)
const idx = args.indexOf(${JSON.stringify(`${pkg.name}@${pkg.version}`)})
if (idx === -1) { writeFileSync(process.env.AGY_TEST_DONE, JSON.stringify({ code: 1, stdout: "", stderr: "shim: bridge spec not found: " + args.join(" ") })); process.exit(1) }
writeFileSync(process.env.AGY_TEST_LOG, JSON.stringify(args))
const child = spawn(process.execPath, [process.env.AGY_TEST_CLI, ...args.slice(idx + 1)], { cwd: process.cwd(), env: process.env, stdio: ["ignore", "pipe", "pipe"], shell: false })
let stdout = ""
let stderr = ""
child.stdout.on("data", (chunk) => { stdout += chunk })
child.stderr.on("data", (chunk) => { stderr += chunk })
child.once("error", (error) => { writeFileSync(process.env.AGY_TEST_DONE, JSON.stringify({ code: -1, stdout, stderr: stderr + "\\n" + error.message })); process.exit(1) })
child.once("close", (code, signal) => { writeFileSync(process.env.AGY_TEST_DONE, JSON.stringify({ code, signal, stdout, stderr })); process.exit(code ?? 1) })
`)
  const npx = join(bin, "npx")
  await writeFile(npx, `#!/bin/sh
exec "$AGY_TEST_NODE" "$AGY_TEST_SHIM" "$@"
`)
  await chmod(npx, 0o755)
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH || ""}`, CODEGRAPH_NO_DOWNLOAD: "1", CODEGRAPH_NO_DAEMON: "1",
    AGY_TEST_NODE: process.execPath, AGY_TEST_SHIM: shim, AGY_TEST_CLI: cli, AGY_TEST_LOG: logFile, AGY_TEST_DONE: doneFile }
  delete env.CODEGRAPH_BRIDGE_DISABLE_HOOK_INIT
  delete env.CODEGRAPH_DIR
  delete env.CODEGRAPH_BRIDGE_PROJECT
  const hook = spawn(process.execPath, ["./scripts/agy-hook.mjs"], { cwd: bundle, env, stdio: ["pipe", "pipe", "pipe"], shell: false })
  let hookStdout = ""
  let hookStderr = ""
  hook.stdout.on("data", (chunk) => { hookStdout += chunk })
  hook.stderr.on("data", (chunk) => { hookStderr += chunk })
  const hookClosed = new Promise((resolve) => hook.once("close", (code) => resolve(code)))
  hook.stdin.end(JSON.stringify({ hookEventName: "SessionStart", cwd: root }))
  assert.equal(await hookClosed, 0, hookStderr)
  const payload = JSON.parse(hookStdout)
  assert.ok(payload.injectSteps[0].systemMessage.systemMessage.includes(root))
  // No MCP process and no MCP query: the index must come from the hook alone.
  await until(async () => {
    const done = JSON.parse(await readFile(doneFile, "utf8").catch(() => "null"))
    return done && done.code !== undefined && (done.code !== 0 || stat(join(root, ".codegraph")).catch(() => null))
  }, "init worker did not finish", 180_000)
  const done = JSON.parse(await readFile(doneFile, "utf8"))
  assert.deepEqual({ code: done.code, stdout: done.stdout, stderr: done.stderr }, { code: 0, stdout: "", stderr: "" })
  const logged = JSON.parse(await readFile(logFile, "utf8"))
  assert.deepEqual(logged.slice(3), ["--prefer-offline", `${pkg.name}@${pkg.version}`, "init", "--host", "agy", "--project", root])
  const status = await readStatus(runtime, root, 10_000)
  assert.equal(status.ok && isReadyStatus(status.status, root), true, JSON.stringify(status))
  assert.equal(await absent(join(root, ".codegraph", LOCK_NAME)), true)
}))

test("官方 agy CLI：隔离 HOME 安装、list、重复同版零写、旧版升级、禁用保持", { timeout: 180_000 }, async (t) => fixture(async (tmp) => {
  const agy = process.env.AGY_TEST_BINARY || "agy"
  let version
  try { version = (await execute(agy, ["--version"])).stdout.trim() } catch { t.skip("official agy CLI unavailable"); return }
  assert.match(version, /^\d+\.\d+\.\d+$/)
  const home = join(tmp, "home")
  await mkdir(home)
  const env = { ...process.env, HOME: home }
  delete env.XDG_CONFIG_HOME
  const list = async () => JSON.parse((await execute(agy, ["plugin", "list", "--json"], { env })).stdout)
  const install = () => installAgy({ env, agy })
  const first = await install()
  assert.equal(first.changed, true)
  assert.equal(first.path, join(home, ".gemini", "config", "plugins", PLUGIN_NAME))
  let entry = (await list()).find((item) => item.name === PLUGIN_NAME)
  assert.equal(entry.version, pkg.version)
  assert.equal(entry.enabled, true)
  const config = join(home, ".gemini", "config", "config.json")
  // agy only writes config.json once an enablement choice is recorded; compare
  // it only when a fresh install happened to create it.
  const configBefore = await readFile(config, "utf8").catch(() => null)
  const configStat = configBefore === null ? null : await stat(config)
  const treeBefore = await tree(first.path)
  const second = await install()
  assert.equal(second.changed, false)
  if (configBefore !== null) {
    assert.equal(await readFile(config, "utf8"), configBefore)
    assert.equal((await stat(config)).mtimeMs, configStat.mtimeMs)
  }
  assert.deepEqual(await tree(first.path), treeBefore)
  // Seed a prior version inside this isolated fixture, register it through the
  // real CLI, then verify the bridge upgrades through the same API.
  const old = join(tmp, "old-plugin")
  const bundle = await readFile(join(first.path, "plugin.json"), "utf8")
  await rm(first.path, { recursive: true, force: true })
  await execute(agy, ["plugin", "uninstall", PLUGIN_NAME], { env }).catch(() => {})
  await mkdir(old)
  await rm(join(tmp, "seed"), { recursive: true, force: true })
  const seeded = join(tmp, "seed")
  const { packageAgy } = await import("../src/agy-plugin.js")
  await packageAgy(seeded)
  await rename(seeded, old)
  const manifestPath = join(old, "plugin.json")
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"))
  manifest.version = "0.0.1"
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  const inventoryPath = join(old, ".bridge-files.json")
  const inventory = JSON.parse(await readFile(inventoryPath, "utf8"))
  inventory["plugin.json"] = hash(await readFile(manifestPath))
  await writeFile(inventoryPath, JSON.stringify(inventory))
  await execute(agy, ["plugin", "install", old], { env })
  assert.equal((await list()).find((item) => item.name === PLUGIN_NAME).version, "0.0.1")
  const upgraded = await install()
  assert.equal(upgraded.changed, true)
  entry = (await list()).find((item) => item.name === PLUGIN_NAME)
  assert.equal(entry.version, pkg.version)
  assert.equal(entry.enabled, true)
  await execute(agy, ["plugin", "disable", PLUGIN_NAME], { env })
  assert.equal((await list()).find((item) => item.name === PLUGIN_NAME).enabled, false)
  const disabled = await install()
  assert.equal(disabled.changed, false)
  assert.equal(disabled.disabled, true)
  assert.equal((await list()).find((item) => item.name === PLUGIN_NAME).enabled, false)
  assert.equal(bundle.length > 0, true)
  t.diagnostic(`agy=${version}; version=${pkg.version}; upgrade 0.0.1 -> ${pkg.version} verified; disabled state preserved`)
}))

async function tree(root, result = {}, prefix = "") {
  for (const entry of await (await import("node:fs/promises")).readdir(root, { withFileTypes: true })) {
    const key = join(prefix, entry.name)
    const path = join(root, entry.name)
    const info = await stat(path)
    result[key] = { mtime: info.mtimeMs, inode: info.ino, mode: info.mode }
    if (entry.isDirectory()) await tree(path, result, key)
    else result[key].hash = hash(await readFile(path))
  }
  return result
}
