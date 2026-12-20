import { Transform } from "node:stream"
import { StringDecoder } from "node:string_decoder"
import { resolveCodexProjectRoot } from "./project.mjs"

function lineStream(onLine) {
  const decoder = new StringDecoder("utf8")
  let pending = ""
  return new Transform({
    transform(chunk, encoding, done) {
      pending += decoder.write(chunk)
      const drain = async () => {
        let end
        while ((end = pending.indexOf("\n")) !== -1) {
          const line = pending.slice(0, end)
          pending = pending.slice(end + 1)
          await onLine(line, this)
        }
      }
      drain().then(() => done(), done)
    },
    flush(done) {
      pending += decoder.end()
      Promise.resolve(pending ? onLine(pending, this) : undefined).then(() => done(), done)
    },
  })
}

/** Emit upstream responses atomically so local replies cannot split their JSON. */
export function createOutputFramer() {
  return lineStream((line, stream) => { stream.push(`${line}\n`) })
}

const tools = new Set(["explore", "search", "callers", "callees", "impact", "node", "status", "files"].map(name => `codegraph_${name}`))

/** Keep cold-start queries away from the unpublished database, without delaying the MCP handshake. */
export function createIndexingGate(root, state, output, recover, start) {
  return lineStream(async (line, stream) => {
    let request
    try { request = JSON.parse(line) } catch { stream.push(`${line}\n`); return }
    const target = request?.params?.arguments?.projectPath
    const managed = state.phase !== "ready" && request?.jsonrpc === "2.0" && request.method === "tools/call" &&
      (typeof request.id === "string" || Number.isInteger(request.id)) && tools.has(request.params?.name) &&
      (target === undefined || target === root || (typeof target === "string" && resolveCodexProjectRoot(target).root === root))
    if (!managed) { stream.push(`${line}\n`); return }
    if (state.phase === "idle") await start()
    // After a failure another session may have published the index.
    else if (state.phase === "failed" && await recover?.()) state.phase = "ready"
    if (state.phase === "ready") { stream.push(`${line}\n`); return }
    const text = state.phase === "failed"
      ? `CodeGraph automatic initialization failed for ${root}: ${state.message}. Use built-in file-reading and search tools for now; fix the initialization failure before retrying.`
      : `CodeGraph is still initializing ${root} in the background. Index readiness has not been confirmed yet. Use built-in file-reading and search tools for now, then retry CodeGraph later in this session. No manual codegraph init or MCP restart is needed.`
    output.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result: {
      content: [{ type: "text", text }],
    } })}\n`)
  })
}

/**
 * Multi-project gate for hosts that share one MCP server across workspaces.
 * Each tool call routes by `projectPath`: untracked or invalid targets pass
 * through, while cold-starting or unhealthy projects receive a local text
 * result without touching the shared upstream session.
 * @param {{ write: (text: string) => unknown }} output
 * @param {(projectPath: unknown) => string | null} resolveTarget
 * @param {(root: string) => Promise<{ action: "forward" } | { action: "initializing" } | { action: "fail", message: string }>} checkProject
 */
export function createMultiProjectIndexingGate(output, resolveTarget, checkProject) {
  return lineStream(async (line, stream) => {
    let request
    try { request = JSON.parse(line) } catch { stream.push(`${line}\n`); return }
    const managed = request?.jsonrpc === "2.0" && request.method === "tools/call" &&
      (typeof request.id === "string" || Number.isInteger(request.id)) && tools.has(request.params?.name)
    if (!managed) { stream.push(`${line}\n`); return }
    const root = resolveTarget(request.params?.arguments?.projectPath)
    if (!root) { stream.push(`${line}\n`); return }
    let decision
    try {
      decision = await checkProject(root)
    } catch (error) {
      decision = { action: "fail", message: error instanceof Error ? error.message : String(error) }
    }
    if (decision?.action === "forward") { stream.push(`${line}\n`); return }
    const text = decision?.action === "fail"
      ? `CodeGraph automatic initialization failed for ${root}: ${decision.message}. Use built-in file-reading and search tools for now; fix the initialization failure before retrying.`
      : `CodeGraph is still initializing ${root} in the background. Index readiness has not been confirmed yet. Use built-in file-reading and search tools for now, then retry CodeGraph later in this session. No manual codegraph init or MCP restart is needed.`
    output.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result: {
      content: [{ type: "text", text }],
    } })}\n`)
  })
}
