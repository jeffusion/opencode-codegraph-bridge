// Linux integration: close/signals target only the CLI leader. Group kill is
// reserved for finally cleanup and can never turn an assertion into a pass.
import test from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { chmod, cp, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { installCodex, PLUGIN_ID } from "../src/codex-plugin.js"
import { isReadyStatus, mcpConfig, readStatus, resolveRuntime, LOCK_NAME } from "../src/internal.js"
import { absent, delay, descendants, fixture, gone, initialize, repository, rpc, until } from "./codex-test-support.mjs"

const execute = promisify(execFile)
const runtime = resolveRuntime()
const cli = resolve("src/cli.js")
const linux = process.platform !== "linux" ? "requires Linux /proc" : false
function start(root, daemon = false, extraEnv = {}) {
  const env = { ...process.env, CODEGRAPH_NO_DOWNLOAD: "1", CODEGRAPH_BRIDGE_AUTO_UPDATE: "0", CODEGRAPH_DAEMON_IDLE_TIMEOUT_MS: "1000", CODEGRAPH_DAEMON_MAX_IDLE_MS: "120000", CODEGRAPH_DAEMON_CLIENT_SWEEP_MS: "100", ...extraEnv }
  delete env.CODEGRAPH_DIR
  if (!daemon) env.CODEGRAPH_NO_DAEMON = "1"
  else delete env.CODEGRAPH_NO_DAEMON
  return rpc(process.execPath, [cli, "mcp", "--host", "codex", "--project", root], { cwd: root, env })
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
async function shutdown(client, root, mode, owned) {
  if (mode === "EOF") client.child.stdin.end()
  else process.kill(client.child.pid, mode)
  await until(() => client.child.exitCode !== null || client.child.signalCode !== null, `${mode} did not stop leader`, 20_000)
  const exit = await client.closed
  assert.equal(exit.code, mode === "EOF" ? 0 : mode === "SIGTERM" ? 143 : 130)
  await until(() => gone(owned), `${mode} left a running owned process`, 12_000)
  await until(() => absent(join(root, ".codegraph", LOCK_NAME)), `${mode} left initialization lock`, 12_000)
}

test("CLI MCP: 后台升级命令挂起时 MCP 正常启动，EOF 取消升级进程", { skip: linux, timeout: 60_000 }, async (t) => fixture(async (tmp) => {
  const codex = process.env.CODEX_TEST_BINARY || "codex"
  try { await execute(codex, ["--version"]) } catch { t.skip("official Codex CLI unavailable"); return }
  const home = join(tmp, "home")
  await installCodex({ env: { ...process.env, CODEX_HOME: home }, codex })
  const bin = join(tmp, "bin")
  const marker = join(tmp, "update.pid")
  await mkdir(bin)
  const wrapper = join(bin, "codex")
  await writeFile(wrapper, `#!/usr/bin/env node\nrequire('fs').writeFileSync(${JSON.stringify(marker)}, String(process.pid)); setInterval(() => {}, 1000)\n`)
  await chmod(wrapper, 0o755)
  const root = await repository(join(tmp, "repo"))
  const client = start(root, false, { CODEX_HOME: home, CODEGRAPH_BRIDGE_AUTO_UPDATE: "1", PATH: `${bin}:${process.env.PATH}` })
  try {
    await initialize(client, root)
    await until(() => absent(marker).then((missing) => !missing), "background updater did not start")
    const updatePid = Number(await readFile(marker, "utf8"))
    assert.equal((await client.request("ping", {})).isError, undefined)
    const owned = [...(await descendants(client.child.pid)).map((row) => row.pid), updatePid]
    await shutdown(client, root, "EOF", owned)
  } finally { await client.cleanup() }
}))

test("CLI MCP: worktree 冷启动返回初始化提示，同一连接恢复 explore 与 watcher，EOF 清理", { skip: linux, timeout: 240_000 }, async () => fixture(async (tmp) => {
  const repo = await repository(join(tmp, "repo"))
  await execute("git", ["-C", repo, "add", "sample.js"])
  await execute("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "-m", "fixture"])
  const root = join(tmp, "worktree with spaces")
  await execute("git", ["-C", repo, "worktree", "add", "--quiet", "--detach", root])
  const client = start(root)
  try {
    await initialize(client, root)
    assert.equal(await absent(join(root, ".codegraph")), true, "initialize + tools/list 不得创建索引")
    for (const arguments_ of [{ query: "CodexBridgeInitialSymbol", projectPath: root }, { query: "CodexBridgeInitialSymbol" }]) {
      const pending = await client.request("tools/call", { name: "codegraph_explore", arguments: arguments_ })
      assert.notEqual(pending.isError, true)
      assert.ok(pending.content.some((item) => item.text?.includes("still initializing") && item.text.includes("retry CodeGraph later in this session")))
      assert.ok(pending.content.every((item) => !/isn't indexed|don't call codegraph/.test(item.text || "")))
    }
    await ready(root, client)
    for (const arguments_ of [{ query: "CodexBridgeInitialSymbol", projectPath: root }, { query: "CodexBridgeInitialSymbol" }]) {
      const result = await client.request("tools/call", { name: "codegraph_explore", arguments: arguments_ })
      assert.notEqual(result.isError, true)
      assert.ok(result.content.some((item) => item.text?.includes("sample.js") && item.text.includes("CODEX_BEFORE_65C1")))
    }
    await writeFile(join(root, "sample.js"), 'export function CodexBridgeWatcherSymbol() { return "CODEX_AFTER_80A9" }\n', { flag: "a" })
    await until(async () => {
      const watched = await client.request("tools/call", { name: "codegraph_explore", arguments: { query: "CodexBridgeWatcherSymbol" } })
      return watched.content?.some((item) => item.text?.includes("sample.js") && item.text.includes("CODEX_AFTER_80A9"))
    }, "watcher did not expose changed source")
    const owned = (await descendants(client.child.pid)).map((row) => row.pid)
    assert.ok(owned.length >= 2, "must observe real launcher")
    await shutdown(client, root, "EOF", owned)
  } finally { await client.cleanup() }
}))

for (const mode of ["SIGTERM", "SIGINT"]) test(`CLI MCP: ${mode} 只发给 leader，worker/launcher 与锁自动清理`, { skip: linux, timeout: 60_000 }, async () => fixture(async (tmp) => {
  const root = await repository(join(tmp, "repo"))
  const client = start(root)
  try {
    await initialize(client, root)
    assert.equal(await absent(join(root, ".codegraph")), true, "initialize + tools/list 不得创建索引")
    const trigger = await client.request("tools/call", { name: "codegraph_explore", arguments: { query: "CodexBridgeInitialSymbol", projectPath: root } })
    assert.notEqual(trigger.isError, true)
    assert.ok(trigger.content.some((item) => item.text?.includes("still initializing") && item.text.includes("retry CodeGraph later in this session")))
    await until(async () => !(await absent(join(root, ".codegraph", LOCK_NAME))), "no real initialization lock observed", 15_000)
    const owned = (await descendants(client.child.pid)).map((row) => row.pid)
    await shutdown(client, root, mode, owned)
  } finally { await client.cleanup() }
}))

test("OpenCode + Codex: 两个真实索引占满时不启动第三个 worker，取消排队后同连接恢复", { skip: linux, timeout: 120_000 }, async (t) => fixture(async (tmp) => {
  const home = join(tmp, "home")
  await mkdir(home)
  const clients = []
  const roots = []
  const held = new Set()
  const query = { name: "codegraph_explore", arguments: { query: "runInitializationWorker" } }
  async function worker(i) {
    for (const { pid } of await descendants(clients[i].child.pid)) {
      const args = await readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "")
      if (args.split("\0").includes(runtime.workerPath)) return pid
    }
  }
  try {
    for (let i = 0; i < 4; i++) {
      const root = join(tmp, `repo-${i}`)
      await execute("git", ["init", "--quiet", root])
      await cp(resolve("src"), join(root, "src"), { recursive: true })
      roots.push(root)
      const [cmd, ...args] = mcpConfig(runtime, root).command
      const client = i % 2 ? start(root, false, { HOME: home }) : rpc(cmd, args, {
        cwd: root, env: { ...process.env, HOME: home, CODEGRAPH_DIR: ".codegraph", CODEGRAPH_NO_DOWNLOAD: "1", CODEGRAPH_NO_DAEMON: "1" },
      })
      clients.push(client)
      await initialize(client, root)
    }
    for (const [i, client] of clients.entries()) {
      assert.equal(await absent(join(roots[i], ".codegraph")), true)
      const result = await client.request("tools/call", query)
      assert.match(result.content[0].text, /still initializing/)
      if (i < 2) {
        // Hold real workers before publication so contention is deterministic.
        await until(async () => {
          if (await absent(join(roots[i], ".codegraph", LOCK_NAME))) return false
          const pid = await worker(i)
          if (!pid) return false
          process.kill(pid, "SIGSTOP")
          held.add(pid)
          return true
        }, `worker ${i} did not start`, 10_000)
      }
    }
    for (const i of [2, 3]) {
      assert.deepEqual(await clients[i].request("ping", {}), {})
      assert.equal(await worker(i), undefined)
      assert.equal(await absent(join(roots[i], ".codegraph")), true)
    }
    t.diagnostic(`OpenCode + Codex workers=${[...held].join(",")}; queued=2`)
    await shutdown(clients[3], roots[3], "EOF", (await descendants(clients[3].child.pid)).map(row => row.pid))
    const orphaned = (await descendants(clients[0].child.pid)).map(row => row.pid)
    clients[0].child.kill("SIGKILL")
    await until(() => clients[0].child.signalCode === "SIGKILL", "launcher did not exit")
    // The paused worker still owns the slot across two admission retries.
    await delay(1_100)
    assert.equal(await worker(2), undefined)
    assert.equal(await absent(join(roots[2], ".codegraph")), true)
    for (const pid of held) process.kill(pid, "SIGCONT")
    held.clear()
    await until(() => gone(orphaned), "orphan worker or MCP did not exit")
    assert.equal(await absent(join(roots[0], ".codegraph", LOCK_NAME)), true)
    const live = clients.slice(1, 3)
    await Promise.all(live.map(async (client, i) => {
      await until(async () => {
        const result = await client.request("tools/call", query)
        return result.content.some(item => item.text?.includes("src/internal.js") && item.text.includes("function runInitializationWorker"))
      }, `repo-${i + 1} could not query the published index`, 60_000)
    }))
    assert.equal(await absent(join(roots[3], ".codegraph")), true)
    await Promise.all(live.map(async (client, i) =>
      shutdown(client, roots[i + 1], "EOF", (await descendants(client.child.pid)).map(row => row.pid))))
  } finally {
    for (const pid of held) { try { process.kill(pid, "SIGCONT") } catch {} }
    await Promise.all(clients.map(client => client.cleanup()))
  }
}))

test("CLI MCP: 初始化锁失败后，外部发布健康索引，同一连接重试恢复", { skip: linux, timeout: 120_000 }, async () => fixture(async (tmp) => {
  const root = await repository(join(tmp, "repo"))
  const lock = join(root, ".codegraph", LOCK_NAME)
  await mkdir(lock, { recursive: true })
  // A fixture-owned stale lock makes the real worker fail without a slow index.
  await writeFile(join(lock, "owner.json"), JSON.stringify({ pid: 2_147_483_647, root }))
  const client = start(root)
  try {
    await initialize(client, root)
    await until(async () => {
      const result = await client.request("tools/call", { name: "codegraph_explore", arguments: { query: "CodexBridgeInitialSymbol", projectPath: root } })
      return result.content?.some((item) => item.text?.includes("automatic initialization failed"))
    }, "worker failure was not surfaced", 15_000)
    assert.equal(await absent(join(root, ".codegraph", "codegraph.db")), true)
    await rm(lock, { recursive: true })
    await execute(runtime.nodePath, ["--liftoff-only", "--disable-warning=ExperimentalWarning", runtime.cliPath, "init", root, "--yes"], {
      cwd: root, env: { ...process.env, CODEGRAPH_NO_DOWNLOAD: "1", CODEGRAPH_NO_DAEMON: "1" }, timeout: 60_000,
    })
    const result = await client.request("tools/call", { name: "codegraph_explore", arguments: { query: "CodexBridgeInitialSymbol", projectPath: root } })
    assert.notEqual(result.isError, true)
    assert.ok(result.content.some((item) => item.text?.includes("CODEX_BEFORE_65C1")))
    const owned = (await descendants(client.child.pid)).map((row) => row.pid)
    await shutdown(client, root, "EOF", owned)
  } finally { await client.cleanup() }
}))

test("共享 daemon: 两个 CLI 客户端，关闭一个另一个继续 ping/explore，最后 idle 清理", { skip: linux, timeout: 240_000 }, async () => fixture(async (tmp) => {
  const root = await repository(join(tmp, "repo"))
  // CodeGraph chooses direct mode on a fresh checkout without .codegraph.
  // The cold background path has its own test above; prepare this independent
  // sharing fixture with CodeGraph's official CLI so a cold-start failure cannot
  // hide whether closing one shared client disrupts the other.
  await execute(runtime.nodePath, ["--liftoff-only", "--disable-warning=ExperimentalWarning", runtime.cliPath, "init", root, "--yes"], {
    cwd: root, env: { ...process.env, CODEGRAPH_NO_DOWNLOAD: "1" }, timeout: 120_000,
  })
  const first = start(root, true)
  let second
  let daemon
  try {
    await initialize(first, root)
    await ready(root, first)
    // Tool registration is intentionally faster than detached daemon startup.
    await until(async () => !await absent(join(root, ".codegraph", "daemon.pid")), "shared daemon did not start", 15_000)
    daemon = JSON.parse(await readFile(join(root, ".codegraph", "daemon.pid"), "utf8"))
    assert.ok(daemon.pid > 0)
    second = start(root, true)
    await initialize(second, root)
    assert.equal(JSON.parse(await readFile(join(root, ".codegraph", "daemon.pid"), "utf8")).pid, daemon.pid)
    const sharedProcesses = new Set((await descendants(daemon.pid)).map((row) => row.pid))
    const owned = (await descendants(first.child.pid)).filter((row) => !sharedProcesses.has(row.pid)).map((row) => row.pid)
    await shutdown(first, root, "EOF", owned)
    assert.equal(await gone([daemon.pid]), false)
    assert.deepEqual(await second.request("ping", {}), {})
    const result = await second.request("tools/call", { name: "codegraph_explore", arguments: { query: "CodexBridgeInitialSymbol" } })
    assert.ok(result.content.some((item) => item.text?.includes("CODEX_BEFORE_65C1")))
    const secondOwned = (await descendants(second.child.pid)).map((row) => row.pid)
    await shutdown(second, root, "SIGTERM", secondOwned)
    await until(async () => await gone([daemon.pid]) && await absent(join(root, ".codegraph", "daemon.pid")), "daemon did not idle-exit after last client", 15_000)
  } finally {
    await first.cleanup()
    await second?.cleanup()
    if (daemon && !await gone([daemon.pid])) { try { process.kill(daemon.pid, "SIGKILL") } catch {} }
  }
}))

test("官方 codex CLI 0.160.0/0.160.1: 临时 CODEX_HOME 安装、list、重复同版零写、禁用不重新启用", { timeout: 120_000 }, async (t) => fixture(async (tmp) => {
  const codex = process.env.CODEX_TEST_BINARY || "codex"
  let version
  try { version = (await execute(codex, ["--version"])).stdout.trim() } catch { t.skip("official Codex CLI unavailable"); return }
  assert.match(version, /^codex-cli 0\.160\.[01]$/)
  const env = { ...process.env, CODEX_HOME: join(tmp, "home") }
  const first = await installCodex({ env, codex })
  assert.equal(first.changed, true)
  const list = JSON.parse((await execute(codex, ["plugin", "list", "--json"], { env })).stdout)
  assert.equal(list.installed.find((entry) => entry.pluginId === PLUGIN_ID)?.enabled, true)
  const config = join(env.CODEX_HOME, "config.toml")
  const before = await stat(config)
  const content = await readFile(config, "utf8")
  assert.equal((await installCodex({ env, codex })).changed, false)
  assert.equal(await readFile(config, "utf8"), content)
  assert.equal((await stat(config)).mtimeMs, before.mtimeMs)
  // Seed a prior native-plugin version only in this isolated fixture, install it
  // through the real CLI, then verify the bridge upgrades through the same API.
  const entry = list.installed.find((item) => item.pluginId === PLUGIN_ID)
  const oldBundle = join(first.store, "plugins", "codegraph-bridge-0.0.1")
  await rename(entry.source.path, oldBundle)
  const manifestPath = join(oldBundle, ".codex-plugin", "plugin.json")
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"))
  manifest.version = "0.0.1"
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  const inventoryPath = join(oldBundle, ".bridge-files.json")
  const inventory = JSON.parse(await readFile(inventoryPath, "utf8"))
  inventory[".codex-plugin/plugin.json"] = createHash("sha256").update(await readFile(manifestPath)).digest("hex")
  await writeFile(inventoryPath, JSON.stringify(inventory))
  const descriptor = join(first.store, ".agents", "plugins", "marketplace.json")
  await writeFile(descriptor, JSON.stringify({ name: "codegraph-bridge", plugins: [{ name: "codegraph-bridge", source: { source: "local", path: "./plugins/codegraph-bridge-0.0.1" } }] }))
  await execute(codex, ["plugin", "add", PLUGIN_ID, "--json"], { env })
  const oldList = JSON.parse((await execute(codex, ["plugin", "list", "--json"], { env })).stdout)
  assert.equal(oldList.installed.find((item) => item.pluginId === PLUGIN_ID).version, "0.0.1")
  assert.equal((await installCodex({ env, codex })).changed, true)
  const upgraded = JSON.parse((await execute(codex, ["plugin", "list", "--json"], { env })).stdout).installed.find((item) => item.pluginId === PLUGIN_ID)
  assert.equal(upgraded.version, first.version)
  assert.equal(upgraded.source.path, entry.source.path)
  assert.equal(upgraded.enabled, true)
  // 0.160.0 exposes add/remove/list but no disable command; represent a user's
  // existing disabled setting solely inside the temporary test fixture.
  const currentConfig = await readFile(config, "utf8")
  assert.match(currentConfig, /enabled = true/)
  await writeFile(config, currentConfig.replace("enabled = true", "enabled = false"))
  assert.equal((await installCodex({ env, codex })).disabled, true)
  assert.equal(JSON.parse((await execute(codex, ["plugin", "list", "--json"], { env })).stdout).installed.find((entry) => entry.pluginId === PLUGIN_ID).enabled, false)
}))
