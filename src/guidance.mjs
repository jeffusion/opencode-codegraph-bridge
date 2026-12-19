export const SYSTEM_PROMPT = "When CodeGraph tools are available in this session, use their exploration capability first to locate and understand relevant code before broad searches or reading unrelated files. Follow their provided instructions and use returned context for targeted reads; avoid re-fetching context already available. If the tools are unavailable or results are insufficient or stale, fall back to permitted file-reading and search tools."

export const CODEX_PROMPT = `${SYSTEM_PROMPT} The first local query starts background indexing if needed. If indexing is in progress, use permitted file reads and searches and retry later in the same session. If multiple CodeGraph servers are available, use one consistently rather than repeating queries across them.`
export const AGY_PROMPT = `${SYSTEM_PROMPT} Initial indexing runs in the background; tool availability does not imply that the index is ready. During initialization, use permitted file-reading and search tools when needed. If multiple CodeGraph servers are available, use one consistently rather than repeating queries across them. The CodeGraph server is shared across workspaces, so pass projectPath with the workspace root below when a tool accepts it. Background indexing and sync start with each session; never claim that indexing succeeded without checking the tool result.`

export const AGY_RULE = `# CodeGraph Bridge

When CodeGraph tools are available in this session and the task concerns the structure of a repository you are working in, use them first to locate and understand relevant code before broad searches or reading unrelated files.

- The CodeGraph MCP server is shared across workspaces. When a tool accepts \`projectPath\`, pass the root of the current workspace (the directory containing \`.git\`), or the directory a user named, as an absolute path.
- Initial indexing and incremental sync run in the background when a session starts. Tool availability alone does not mean the index is ready; if a result reports the project is not indexed, or results are insufficient or stale, fall back to permitted file-reading and search tools instead of retrying.
- Follow the tools' own instructions and use the returned context for targeted reads; avoid re-fetching context you already have.
- If several CodeGraph servers are available, use one consistently rather than repeating queries across them.
- Never claim that indexing succeeded without checking the tool result.
`

/** @param {string[]} roots */
export function buildAgyPrompt(roots = []) {
  const unique = [...new Set(roots.filter((root) => typeof root === "string" && root))]
  if (!unique.length) return AGY_PROMPT
  const list = unique.map((root) => `"${root}"`).join(", ")
  return `${AGY_PROMPT} Current workspace projectPath: ${unique.length === 1 ? `"${unique[0]}"` : list}.`
}
