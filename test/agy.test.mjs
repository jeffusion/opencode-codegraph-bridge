import test from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, writeFile } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { dirname, join, parse } from "node:path"
import { Readable } from "node:stream"
import { createRequire } from "node:module"
import { resolveGitProjectRoot } from "../src/project.mjs"
import { canScheduleInit, canScheduleSync, contextForEvent, defaultSpawnInit, extractEditedRoot, extractProjectRoots, isSyncThrottled, POST_TOOL_MATCHER, runHook, SYNC_THROTTLE_MS } from "../src/agy-hook.mjs"
import { createMultiProjectIndexingGate } from "../src/indexing.mjs"
import { AGY_PROMPT, AGY_RULE, buildAgyPrompt, CODEX_PROMPT, SYSTEM_PROMPT } from "../src/guidance.mjs"
import { installAgy, packageAgy, pluginFiles, PLUGIN_NAME, verifyBundle } from "../src/agy-plugin.js"
import { run } from "../src/cli.js"
import { absent, descendants, gone, rpc, until } from "./codex-test-support.mjs"

const pkg = createRequire(import.meta.url)("../package.json")
const hash = (data) => createHash("sha256").update(data).digest("hex")
async function temporary(fn) {
  const root = await mkdtemp(join(tmpdir(), "agy-unit-"))
  try { return await fn(root) } finally { await rm(root, { recursive: true, force: true }) }
}
async function git(root) {
  await mkdir(root, { recursive: true })
  execFileSync("git", ["init", "--quiet", root])
  return root
}
async function tree(root, result = {}, prefix = "") {
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const key = join(prefix, entry.name)
    const path = join(root, entry.name)
    const info = await stat(path)
    result[key] = { mtime: info.mtimeMs, inode: info.ino, mode: info.mode }
    if (entry.isDirectory()) await tree(path, result, key)
    else result[key].hash = hash(await readFile(path))
  }
  return result
}
function fake(home) {
  const plugins = join(home, ".gemini", "config", "plugins")
  const target = join(plugins, PLUGIN_NAME)
  const state = { list: [], calls: [], failInstall: false, failValidate: false, copies: new Map() }
  state.entry = (version = pkg.version, enabled = true, path = target) => ({ name: PLUGIN_NAME, enabled, version, source: "antigravity", path })
  state.command = async (binary, args, env) => {
    state.calls.push([binary, ...args])
    if (binary !== "agy") return "v1"
    if (args.join(" ") === "--version") return "1.5.32"
    if (args.join(" ") === "plugin list --json") return JSON.stringify(state.list)
    if (args[1] === "validate") { if (state.failValidate) throw new Error("simulated validate failure"); return "{}" }
    if (args[1] === "install") {
      if (state.failInstall) throw new Error("simulated install failure")
      const staging = args[2]
      await mkdir(dirname(target), { recursive: true })
      await rm(target, { recursive: true, force: true })
      execFileSync("cp", ["-a", staging, target])
      state.copies.set(target, await tree(target))
      state.list = [state.entry()]
      return `Installed to ${target}`
    }
    throw new Error(`Unexpected command: ${args}`)
  }
  state.install = (extra = {}) => installAgy({ env: { ...process.env, HOME: home }, command: state.command, ...extra })
  state.home = home
  state.target = target
  return state
}

test("Antigravity Git 根：委托共享解析且 Codex 文案不变", async () => temporary(async (root) => {
  const repo = await git(join(root, "repo"))
  const child = join(repo, "nested")
  await mkdir(child)
  assert.equal(resolveGitProjectRoot(child, "Antigravity").root, repo)
  assert.equal(resolveGitProjectRoot(null, "Antigravity").reason, "Antigravity 未提供项目目录")
  assert.equal(resolveGitProjectRoot(null, "Codex").reason, "Codex 未提供项目目录")
  for (const invalid of ["", join(root, "missing"), root, parse(root).root, homedir()]) {
    assert.equal(resolveGitProjectRoot(invalid, "Antigravity").root, null, String(invalid))
  }
}))

test("Hook 仅解析 SessionStart 的安全 Git 根并去重，输出严格 protojson", async () => temporary(async (root) => {
  const repo = await git(join(root, "repo"))
  await writeFile(join(repo, "sample.js"), "export const sample = 1\n")
  execFileSync("git", ["-C", repo, "add", "sample.js"])
  execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "-m", "fixture"])
  const other = await git(join(root, "other"))
  const nested = join(repo, "nested")
  await mkdir(nested)
  const worktree = join(root, "worktree")
  execFileSync("git", ["-C", repo, "worktree", "add", "--quiet", "--detach", worktree])
  const event = { hookEventName: "SessionStart", cwd: nested, workspacePaths: [repo, nested, other, join(root, "plain"), homedir()] }
  assert.deepEqual(extractProjectRoots(event), [repo, other])
  assert.deepEqual(extractProjectRoots({ hookEventName: "SessionStart", cwd: worktree }), [worktree])
  for (const invalid of [null, [], {}, "x", { hookEventName: "PreToolUse", cwd: repo }, { hookEventName: "SessionStart", cwd: root }, { hookEventName: "SessionStart", cwd: homedir() }]) {
    assert.deepEqual(extractProjectRoots(invalid), [])
    assert.deepEqual(contextForEvent(invalid, { scheduleInit: false }), {})
  }
  const result = contextForEvent(event, { scheduleInit: false })
  assert.deepEqual(Object.keys(result), ["injectSteps"])
  assert.deepEqual(Object.keys(result.injectSteps[0]), ["systemMessage"])
  assert.deepEqual(Object.keys(result.injectSteps[0].systemMessage), ["systemMessage"])
  assert.equal(result.injectSteps[0].systemMessage.systemMessage, buildAgyPrompt([repo, other]))
  assert.ok(result.injectSteps[0].systemMessage.systemMessage.includes(`projectPath: "${repo}", "${other}".`))
  assert.ok(buildAgyPrompt([]) === AGY_PROMPT)
  assert.ok(buildAgyPrompt(["/a", "/a"]).endsWith('projectPath: "/a".'))
  for (const input of ["{", "null", "x".repeat(65537), JSON.stringify(event)]) {
    let out = ""
    await runHook(Readable.from([input.slice(0, 20), input.slice(20)]), { write: (value) => { out += value } }, { scheduleInit: false })
    assert.equal(out.split("\n").length, 2)
    const parsed = JSON.parse(out)
    assert.equal(Object.keys(parsed).length === 1, input.startsWith("{\"hookEventName\""))
  }
}))

test("Hook 为安全根调度后台 init，符号链接与活锁跳过；禁用开关生效", async () => temporary(async (root) => {
  const repo = await git(join(root, "repo"))
  const scheduled = []
  const event = { hookEventName: "SessionStart", cwd: repo }
  assert.equal(canScheduleInit(repo), true)
  contextForEvent(event, { spawnInit: (r) => scheduled.push(r) })
  assert.deepEqual(scheduled, [repo])
  const linked = join(repo, ".codegraph")
  const outside = join(root, "outside")
  await mkdir(outside)
  await symlink(outside, linked)
  scheduled.length = 0
  contextForEvent(event, { spawnInit: (r) => scheduled.push(r) })
  assert.deepEqual(scheduled, [])
  await rm(linked)
  const lock = join(repo, ".codegraph", ".opencode-codegraph-auto.init.lock")
  await mkdir(lock, { recursive: true })
  await writeFile(join(lock, "owner.json"), JSON.stringify({ pid: process.pid }))
  contextForEvent(event, { spawnInit: (r) => scheduled.push(r) })
  assert.deepEqual(scheduled, [])
  await writeFile(join(lock, "owner.json"), JSON.stringify({ pid: 2147483646 }))
  contextForEvent(event, { spawnInit: (r) => scheduled.push(r) })
  assert.deepEqual(scheduled, [repo])
  const before = process.env.CODEGRAPH_BRIDGE_DISABLE_HOOK_INIT
  process.env.CODEGRAPH_BRIDGE_DISABLE_HOOK_INIT = "1"
  try {
    scheduled.length = 0
    contextForEvent(event, { spawnInit: (r) => scheduled.push(r) })
    assert.deepEqual(scheduled, [])
  } finally {
    if (before === undefined) delete process.env.CODEGRAPH_BRIDGE_DISABLE_HOOK_INIT
    else process.env.CODEGRAPH_BRIDGE_DISABLE_HOOK_INIT = before
  }
  // The real spawner must never throw and must not leave a child in this test's tree.
  assert.equal(typeof defaultSpawnInit(repo), "boolean")
}))

test("原生插件固定当前精确版本且可独立运行 Hook 与 MCP/init bootstrap", async () => temporary(async (root) => {
  const files = await pluginFiles()
  const manifest = JSON.parse(files["plugin.json"])
  assert.equal(manifest.name, PLUGIN_NAME)
  assert.equal(manifest.version, pkg.version)
  const mcp = JSON.parse(files["mcp_config.json"]).mcpServers.codegraph
  assert.equal(mcp.command, "node")
  assert.deepEqual(mcp.args, ["${PLUGIN_ROOT}/scripts/mcp-bootstrap.mjs"])
  assert.equal(mcp.env.CODEGRAPH_NO_DOWNLOAD, "1")
  assert.equal(mcp.tools.codegraph_explore.eager, true)
  const hookConfig = JSON.parse(files["hooks.json"])[PLUGIN_NAME]
  const hooks = hookConfig.SessionStart
  assert.equal(hooks[0].command, "node ./scripts/agy-hook.mjs")
  assert.equal(hookConfig.PostToolUse[0].matcher, POST_TOOL_MATCHER)
  assert.equal(hookConfig.PostToolUse[0].hooks[0].command, "node ./scripts/agy-hook.mjs")
  assert.equal(hookConfig.PostToolUse[0].hooks[0].timeout, 10)
  assert.match(files["rules/AGENTS.md"], /projectPath/)
  assert.match(files["rules/AGENTS.md"], /maxFiles/)
  assert.ok(!files["rules/AGENTS.md"].includes("instead of retrying"))
  assert.ok(AGY_PROMPT.includes("maxFiles: 3 or 4"))
  assert.ok(AGY_PROMPT.includes("retry CodeGraph later in this session"))
  assert.ok(AGY_RULE.includes("maxFiles"))
  assert.ok(!AGY_RULE.includes("instead of retrying"))
  assert.ok(!SYSTEM_PROMPT.includes("maxFiles"))
  assert.ok(!CODEX_PROMPT.includes("maxFiles"))
  assert.match(files["skills/codegraph-exploration/SKILL.md"], /^name: codegraph-exploration$/m)
  assert.match(files["skills/codegraph-exploration/SKILL.md"], /maxFiles: 3/)
  assert.ok(files["scripts/mcp-bootstrap.mjs"].includes(`runNpxBridge("${pkg.name}@${pkg.version}", ["mcp", "--host", "agy"])`))
  assert.ok(files["scripts/init-bootstrap.mjs"].includes(`["init", "--host", "agy", "--project", project]`))
  const target = join(root, "market")
  await packageAgy(target)
  const repo = await git(join(root, "repo"))
  const hook = execFileSync(process.execPath, [join(target, "scripts", "agy-hook.mjs")], {
    cwd: root, env: { ...process.env, CODEGRAPH_BRIDGE_DISABLE_HOOK_INIT: "1" }, input: JSON.stringify({ hookEventName: "SessionStart", cwd: repo }), encoding: "utf8",
  })
  assert.equal(JSON.parse(hook).injectSteps[0].systemMessage.systemMessage, buildAgyPrompt([repo]))
  await assert.rejects(packageAgy(target), /empty safe directory/)
  const empty = join(root, "empty")
  await mkdir(empty)
  await packageAgy(empty)
  assert.ok(await stat(join(empty, "plugin.json")))
}))

test("首次安装先 validate --strict 再 install，同版重复零写入", async () => temporary(async (root) => {
  const state = fake(join(root, "home"))
  assert.equal((await state.install()).changed, true)
  const validateIndex = state.calls.findIndex((call) => call[2] === "validate")
  const installIndex = state.calls.findIndex((call) => call[2] === "install")
  assert.ok(validateIndex >= 0 && installIndex > validateIndex)
  const before = await tree(state.target)
  const calls = state.calls.length
  assert.deepEqual(await state.install(), { changed: false, disabled: false, version: pkg.version, path: state.target })
  assert.deepEqual(await tree(state.target), before)
  assert.ok(state.calls.slice(calls).every((call) => !["install", "validate"].includes(call[1])))
  assert.ok(await stat(join(state.home, ".gemini", "config", ".codegraph-bridge.install.lock")).then(() => false, (error) => error.code === "ENOENT"))
}))

test("禁用插件保持禁用；高版本不降级；冲突路径、重复与非法列表拒绝", async () => temporary(async (root) => {
  for (const [version, enabled] of [[pkg.version, false], ["999.0.0", true], ["0.0.1", false]]) {
    const state = fake(join(root, `${version}-${enabled}`))
    await state.install()
    if (version !== pkg.version) {
      await rename(state.target, `${state.target}-old`)
      state.copies.delete(state.target)
      execFileSync("cp", ["-a", `${state.target}-old`, state.target])
      // Keep the inventory consistent with the fake older/newer manifest.
      const manifestPath = join(state.target, "plugin.json")
      const manifest = JSON.parse(await readFile(manifestPath, "utf8"))
      manifest.version = version
      await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + "\n")
      const inventoryPath = join(state.target, ".bridge-files.json")
      const inventory = JSON.parse(await readFile(inventoryPath, "utf8"))
      inventory["plugin.json"] = hash(await readFile(manifestPath))
      await writeFile(inventoryPath, JSON.stringify(inventory))
    }
    state.list = [state.entry(version, enabled)]
    const before = await tree(state.target)
    state.calls = []
    const result = await state.install()
    assert.equal(result.changed, false)
    assert.equal(result.disabled, !enabled)
    assert.equal(result.version, version)
    assert.deepEqual(await tree(state.target), before)
    assert.ok(state.calls.every((call) => !["install", "validate"].includes(call[1])))
  }
  const conflict = fake(join(root, "conflict"))
  conflict.list = [{ ...conflict.entry(), path: join(conflict.home, "elsewhere") }]
  await assert.rejects(conflict.install(), /different path/)
  const duplicate = fake(join(root, "duplicate"))
  duplicate.list = [duplicate.entry(), duplicate.entry()]
  await assert.rejects(duplicate.install(), /Multiple/)
  const unsupported = fake(join(root, "unsupported"))
  unsupported.list = [{ ...unsupported.entry(), version: "^1.0.0" }]
  await assert.rejects(unsupported.install(), /unsupported/)
  await assert.rejects(installAgy({ env: { HOME: "relative" }, command: async () => { throw new Error("must not invoke") } }), /absolute path/)
}))

test("未拥有、符号链接、篡改目录与 busy 锁拒绝；install/validate 失败释放锁", async () => temporary(async (root) => {
  const unowned = fake(join(root, "unowned"))
  await mkdir(unowned.target, { recursive: true })
  await writeFile(join(unowned.target, "keep"), "untouched")
  await assert.rejects(unowned.install(), /Unsafe owned plugin|owned by this bridge/)
  assert.equal(await readFile(join(unowned.target, "keep"), "utf8"), "untouched")
  const outside = join(root, "outside")
  await mkdir(outside)
  const linked = fake(join(root, "linked"))
  await mkdir(join(linked.home, ".gemini", "config", "plugins"), { recursive: true })
  await symlink(outside, linked.target)
  await assert.rejects(linked.install(), /Unsafe|owned|different path/)
  assert.deepEqual(await readdir(outside), [])
  for (const kind of ["file", "inventory", "owner"]) {
    const state = fake(join(root, kind))
    await state.install()
    if (kind === "file") await writeFile(join(state.target, "scripts", "agy-hook.mjs"), "modified")
    if (kind === "inventory") await writeFile(join(state.target, ".bridge-files.json"), "{}")
    if (kind === "owner") await writeFile(join(state.target, ".bridge-owner.json"), JSON.stringify({ owner: "someone-else" }))
    const before = await tree(state.target)
    await assert.rejects(state.install(), /modified|inventory|owned by this bridge/)
    assert.deepEqual(await tree(state.target), before)
  }
  const busy = fake(join(root, "busy"))
  await mkdir(join(busy.home, ".gemini", "config", ".codegraph-bridge.install.lock"), { recursive: true })
  await assert.rejects(busy.install(), /busy/)
  const failing = fake(join(root, "failing"))
  failing.failValidate = true
  await assert.rejects(failing.install(), /validate failure/)
  await assert.rejects(stat(join(failing.home, ".gemini", "config", ".codegraph-bridge.install.lock")), { code: "ENOENT" })
  assert.equal(await absent(failing.target), true)
  failing.failValidate = false
  failing.failInstall = true
  await assert.rejects(failing.install(), /install failure/)
  await assert.rejects(stat(join(failing.home, ".gemini", "config", ".codegraph-bridge.install.lock")), { code: "ENOENT" })
  failing.failInstall = false
  assert.equal((await failing.install()).changed, true)
}))

test("锁内复核保护交错升级和禁用状态", async () => temporary(async (root) => {
  for (const [version, enabled] of [["999.0.0", true], [pkg.version, false]]) {
    const state = fake(join(root, `${version}-${enabled}`))
    await state.install()
    if (version !== pkg.version) {
      const old = `${state.target}-x`
      await rename(state.target, old)
      execFileSync("cp", ["-a", old, state.target])
      const manifestPath = join(state.target, "plugin.json")
      const manifest = JSON.parse(await readFile(manifestPath, "utf8"))
      manifest.version = version
      await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + "\n")
      const inventoryPath = join(state.target, ".bridge-files.json")
      const inventory = JSON.parse(await readFile(inventoryPath, "utf8"))
      inventory["plugin.json"] = hash(await readFile(manifestPath))
      await writeFile(inventoryPath, JSON.stringify(inventory))
    }
    const original = state.command
    let reads = 0
    state.command = async (binary, args, env) => {
      if (args.join(" ") === "plugin list --json") {
        state.list = ++reads === 1 ? [] : [state.entry(version, enabled)]
      }
      return original(binary, args, env)
    }
    state.install = (extra) => installAgy({ env: { ...process.env, HOME: state.home }, command: state.command, ...extra })
    state.calls = []
    const before = await tree(state.target)
    const result = await state.install()
    assert.equal(result.changed, false)
    assert.equal(result.version, version)
    assert.equal(result.disabled, !enabled)
    assert.ok(reads >= 2, "must query installed state again inside the lock")
    assert.deepEqual(await tree(state.target), before)
    assert.ok(state.calls.every((call) => !["install", "validate"].includes(call[1])))
  }
}))

test("CLI 参数校验：agy 不接受 --format，init 需要 --project，mcp/init/package-agy 正确路由", async () => temporary(async (root) => {
  const stream = () => {
    let out = ""
    let err = ""
    return { stdout: { write: (v) => { out += v } }, stderr: { write: (v) => { err += v } }, text: () => ({ out, err }) }
  }
  const env = { ...process.env, HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "xdg") }
  const help = stream()
  assert.equal(await run({ args: ["--help"], env, ...help }), 0)
  for (const text of ["--host opencode|codex|agy", "init --host agy --project DIR", "package-agy --output DIR"]) assert.ok(help.text().out.includes(text))
  for (const args of [["install", "--host", "agy", "--format", "v2"], ["init", "--host", "codex", "--project", "/x"], ["init", "--host", "agy"], ["mcp"], ["mcp", "--host", "opencode"], ["package-agy", "--host", "agy"], ["unknown"]]) {
    const s = stream()
    assert.equal(await run({ args, env, ...s }), 1, args.join(" "))
    assert.match(s.text().err, /Invalid options|Usage:/)
  }
  const missing = stream()
  assert.equal(await run({ args: ["init", "--host", "agy", "--project", join(root, "nope")], env, ...missing }), 1)
  assert.match(missing.text().err, /不存在或不可读/)
  const packaged = stream()
  assert.equal(await run({ args: ["package-agy", "--output", join(root, "pkg")], env, ...packaged }), 0)
  assert.match(packaged.text().out, /Generated Antigravity plugin/)
}))

for (const mode of ["EOF", "SIGTERM", "SIGINT"]) test(`生成的 npm bootstrap：保留 cwd、独立 prefix、${mode} 清理`, { skip: process.platform !== "linux", timeout: 30_000 }, async () => temporary(async (root) => {
  const bin = join(root, "bin with spaces")
  await mkdir(bin)
  await writeFile(join(bin, "npx"), `#!/usr/bin/env node
const { spawn } = require("node:child_process")
const { createInterface } = require("node:readline")
spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" })
createInterface({ input: process.stdin }).on("line", line => {
  const message = JSON.parse(line)
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { cwd: process.cwd(), args: process.argv.slice(2) } }) + "\\n")
})
`, { mode: 0o755 })
  const bootstrap = await readFile("src/agy-bootstrap.mjs", "utf8")
  const entry = join(root, "agy-bootstrap.mjs")
  await writeFile(entry, `${bootstrap}\nprocess.exitCode = await runNpxBridge("${pkg.name}@${pkg.version}", ["mcp", "--host", "agy"])\n`)
  const project = await git(join(root, "project with spaces"))
  const client = rpc(process.execPath, [entry], { cwd: project, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } })
  let prefix
  try {
    const result = await client.request("probe", {})
    assert.equal(result.cwd, project)
    assert.equal(result.args[0], "--prefix")
    prefix = result.args[1]
    assert.notEqual(prefix, project)
    assert.deepEqual(await readdir(prefix), [])
    assert.deepEqual(result.args.slice(2), ["--yes", "--prefer-offline", `${pkg.name}@${pkg.version}`, "mcp", "--host", "agy"])
    await until(async () => (await descendants(client.child.pid)).length >= 3, "stub worker not observed")
    const owned = (await descendants(client.child.pid)).map((row) => row.pid)
    if (mode === "EOF") client.child.stdin.end()
    else process.kill(client.child.pid, mode)
    await until(() => client.child.exitCode !== null || client.child.signalCode !== null, "bootstrap leader did not stop", 20_000)
    assert.equal((await client.closed).code, mode === "EOF" ? 0 : mode === "SIGTERM" ? 143 : 130)
    await until(() => gone(owned), "bootstrap left running descendants", 10_000)
    assert.equal(await absent(prefix), true)
  } finally { await client.cleanup() }
}))


test("多项目冷启动门禁：按 projectPath 路由、拦截未索引并返回可重试文案、透传就绪与失败", async () => {
  const root = "/tmp/project-alpha"
  let checkCalls = []
  const decisions = new Map()
  const output = { text: "", write(value) { this.text += value } }
  const gate = createMultiProjectIndexingGate(
    output,
    (raw) => (typeof raw === "string" && raw ? raw : null),
    async (target) => {
      checkCalls.push(target)
      return decisions.get(target) || { action: "forward" }
    },
  )
  const send = (obj) => new Promise((resolve) => {
    gate.write(`${JSON.stringify(obj)}\n`)
    gate.once("drain", resolve)
    setImmediate(resolve)
  })
  const lines = []
  gate.on("data", (chunk) => { for (const line of chunk.toString().split("\n")) if (line) lines.push(JSON.parse(line)) })
  // Non-managed traffic passes straight through.
  await send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })
  await send({ jsonrpc: "2.0", method: "notifications/initialized" })
  assert.equal(checkCalls.length, 0)
  assert.equal(lines.length, 2)
  // Unknown target passes through without invoking checkProject.
  await send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "codegraph_explore", arguments: { query: "x" } } })
  assert.equal(checkCalls.length, 0)
  assert.equal(lines.length, 3)
  // Initializing project gets a retryable local response, upstream untouched.
  decisions.set(root, { action: "initializing" })
  await send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "codegraph_explore", arguments: { query: "x", projectPath: root } } })
  const initReply = JSON.parse(output.text.trim())
  assert.equal(initReply.id, 3)
  assert.match(initReply.result.content[0].text, /still initializing/)
  assert.match(initReply.result.content[0].text, /retry CodeGraph later in this session/)
  assert.equal(lines.length, 3)
  // Failed/unhealthy project gets a failure reply, upstream untouched.
  output.text = ""
  decisions.set(root, { action: "fail", message: "unsafe link" })
  await send({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "codegraph_explore", arguments: { query: "x", projectPath: root } } })
  const failReply = JSON.parse(output.text.trim())
  assert.equal(failReply.id, 4)
  assert.match(failReply.result.content[0].text, /automatic initialization failed/)
  assert.match(failReply.result.content[0].text, /unsafe link/)
  assert.equal(lines.length, 3)
  // Ready project passes through to upstream.
  decisions.set(root, { action: "forward" })
  await send({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "codegraph_explore", arguments: { query: "x", projectPath: root } } })
  assert.equal(lines.length, 4)
  assert.equal(lines.at(-1).id, 5)
  // Non-codegraph tool is never gated.
  decisions.set(root, { action: "initializing" })
  await send({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "other_tool", arguments: { projectPath: root } } })
  assert.equal(lines.length, 5)
  gate.end()
})

test("PostToolUse 节流同步：已有库触发、窗口内去重、超窗放行、无库与忽略路径跳过、严格返回空对象", async () => temporary(async (root) => {
  const repo = await git(join(root, "repo"))
  const file = join(repo, "src", "sample.js")
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, "export const sample = 1\n")
  const stamps = join(root, "stamps")
  const scheduled = []
  const event = { hookEventName: "PostToolUse", cwd: repo, toolCall: { name: "edit_file", args: { Path: file } } }
  // No database yet: never triggers a first index from PostToolUse.
  assert.deepEqual(contextForEvent(event, { spawnInit: (r) => scheduled.push(r), stampDir: stamps, now: 1_000_000 }), {})
  assert.deepEqual(scheduled, [])
  assert.equal(canScheduleSync(repo), false)
  // Create a published database.
  await mkdir(join(repo, ".codegraph"), { recursive: true })
  await writeFile(join(repo, ".codegraph", "codegraph.db"), "sqlite")
  assert.equal(canScheduleSync(repo), true)
  // First edit schedules a sync and returns strict {} (no keys).
  const first = contextForEvent(event, { spawnInit: (r) => scheduled.push(r), stampDir: stamps })
  assert.deepEqual(first, {})
  assert.deepEqual(scheduled, [repo])
  // Within throttle window: skipped (mtime is real wall clock).
  scheduled.length = 0
  assert.deepEqual(contextForEvent(event, { spawnInit: (r) => scheduled.push(r), stampDir: stamps }), {})
  assert.deepEqual(scheduled, [])
  assert.equal(isSyncThrottled(repo, { stampDir: stamps }), true)
  // After the window: schedules again once the stamp age passes the threshold.
  const stampFile = await readdir(stamps).then((files) => join(stamps, files[0]))
  const past = new Date(Date.now() - SYNC_THROTTLE_MS - 5_000)
  await (await import("node:fs/promises")).utimes(stampFile, past, past)
  // A single hook invocation past the window schedules and refreshes the stamp.
  assert.deepEqual(contextForEvent(event, { spawnInit: (r) => scheduled.push(r), stampDir: stamps }), {})
  assert.deepEqual(scheduled, [repo])
  assert.equal(isSyncThrottled(repo, { stampDir: stamps }), true)
  // Throttled sync stamps never live inside the repository.
  const inside = join(repo, "sync-stamps")
  assert.equal(await stat(inside).then(() => true, () => false), false)
  // Erroring edits are ignored.
  scheduled.length = 0
  const errorEvent = { ...event, error: "edit failed" }
  assert.deepEqual(contextForEvent(errorEvent, { spawnInit: (r) => scheduled.push(r), stampDir: join(root, "stamps2") }), {})
  assert.deepEqual(scheduled, [])
  // Edits to ignored paths (.git/.codegraph/.gemini/node_modules) or outside a Git repo are ignored.
  for (const ignored of [".git/HEAD", ".codegraph/x", ".gemini/x", "node_modules/x/y.js"]) {
    assert.equal(extractEditedRoot({ ...event, toolCall: { args: { Path: join(repo, ignored) } } }), null, ignored)
  }
  assert.equal(extractEditedRoot({ ...event, cwd: root, toolCall: { args: { Path: join(root, "not-git.js") } } }), null)
  // Relative edit path resolves against cwd.
  assert.equal(extractEditedRoot({ hookEventName: "PostToolUse", cwd: repo, toolCall: { args: { Path: "src/sample.js" } } }), repo)
  // Live init lock blocks sync.
  const lock = join(repo, ".codegraph", ".opencode-codegraph-auto.init.lock")
  await mkdir(lock, { recursive: true })
  await writeFile(join(lock, "owner.json"), JSON.stringify({ pid: process.pid }))
  assert.equal(canScheduleSync(repo), false)
  scheduled.length = 0
  assert.deepEqual(contextForEvent(event, { spawnInit: (r) => scheduled.push(r), stampDir: join(root, "stamps3"), now: 5_000_000 }), {})
  assert.deepEqual(scheduled, [])
  // Disabled hook init switch also disables post-tool sync.
  await rm(lock, { recursive: true, force: true })
  const before = process.env.CODEGRAPH_BRIDGE_DISABLE_HOOK_INIT
  process.env.CODEGRAPH_BRIDGE_DISABLE_HOOK_INIT = "1"
  try {
    assert.deepEqual(contextForEvent(event, { spawnInit: (r) => scheduled.push(r), stampDir: join(root, "stamps4"), now: 6_000_000 }), {})
    assert.deepEqual(scheduled, [])
  } finally {
    if (before === undefined) delete process.env.CODEGRAPH_BRIDGE_DISABLE_HOOK_INIT
    else process.env.CODEGRAPH_BRIDGE_DISABLE_HOOK_INIT = before
  }
  // runHook outputs strict {} for PostToolUse.
  let out = ""
  await runHook(Readable.from([JSON.stringify(event)]), { write: (value) => { out += value } }, { scheduleInit: false })
  assert.equal(out.trim(), "{}")
}))
