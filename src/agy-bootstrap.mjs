import { spawn } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

/**
 * Run the pinned bridge package through npx with an isolated npm prefix, so npm
 * never mistakes a same-name, same-version source checkout for an installed
 * package. Copied into the Antigravity plugin as scripts/agy-bootstrap.mjs.
 *
 * MCP mode (default) forwards stdio and owns the child's process group: EOF,
 * SIGTERM and SIGINT stop the whole group, then the temporary prefix is removed.
 * Background mode (`stdio: "ignore"`) serves the fire-and-forget init started by
 * the session hook: the child never inherits the hook's stdio, and this process
 * stays alive only to remove the prefix once the child has exited.
 *
 * @param {string} packageSpec
 * @param {string[]} bridgeArgs
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv, stdio?: "ignore" }} [options]
 */
export async function runNpxBridge(packageSpec, bridgeArgs, options = {}) {
  const prefix = await mkdtemp(join(tmpdir(), "codegraph-npm-"))
  const background = options.stdio === "ignore"
  try {
    return await new Promise((resolveResult, reject) => {
      const child = spawn("npx", ["--prefix", prefix, "--yes", "--prefer-offline", packageSpec, ...bridgeArgs], {
        cwd: options.cwd || process.cwd(), env: options.env || process.env, shell: false,
        detached: process.platform !== "win32", stdio: background ? ["ignore", "ignore", "ignore"] : ["pipe", "pipe", "pipe"],
      })
      const kill = (signal) => {
        try {
          if (process.platform === "win32") child.kill(signal)
          else process.kill(-child.pid, signal)
        } catch { /* The owned group may already have exited. */ }
      }
      if (background) {
        const forward = (signal) => kill(signal)
        process.on("SIGTERM", forward)
        process.on("SIGINT", forward)
        child.once("error", (error) => { process.removeListener("SIGTERM", forward); process.removeListener("SIGINT", forward); reject(error) })
        child.once("close", (code, signal) => {
          process.removeListener("SIGTERM", forward)
          process.removeListener("SIGINT", forward)
          resolveResult(code ?? (signal === "SIGINT" ? 130 : 143))
        })
        return
      }
      const input = process.stdin
      let stopping = false
      let stopCode
      let timer
      const stop = (signal = "SIGTERM", code = 0) => {
        if (stopping) return
        stopping = true
        stopCode = code
        input.unpipe(child.stdin)
        child.stdin.end()
        kill(signal)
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
      process.stdout.once("error", onOutputError)
      child.stdin.on("error", () => {})
      child.stdout.pipe(process.stdout, { end: false })
      child.stderr.pipe(process.stderr, { end: false })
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
        process.stdout.removeListener("error", onOutputError)
        process.removeListener("SIGTERM", onTerm)
        process.removeListener("SIGINT", onInt)
        input.pause()
      }
      child.once("error", async (error) => { await cleanup(); reject(error) })
      child.once("close", async (code, signal) => { await cleanup(); resolveResult(stopCode ?? code ?? (signal === "SIGINT" ? 130 : 143)) })
    })
  } finally { await rm(prefix, { recursive: true, force: true }) }
}
