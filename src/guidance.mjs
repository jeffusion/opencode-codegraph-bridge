export const SYSTEM_PROMPT = "When CodeGraph tools are available in this session, use their exploration capability first to locate and understand relevant code before broad searches or reading unrelated files. Follow their provided instructions and use returned context for targeted reads; avoid re-fetching context already available. If the tools are unavailable or results are insufficient or stale, fall back to permitted file-reading and search tools."

export const CODEX_PROMPT = `${SYSTEM_PROMPT} The first local query starts background indexing if needed. If indexing is in progress, use permitted file reads and searches and retry later in the same session. If multiple CodeGraph servers are available, use one consistently rather than repeating queries across them.`
export const AGY_PROMPT = `${SYSTEM_PROMPT} The CodeGraph server is shared across workspaces, so pass projectPath with the workspace root below when a tool accepts it. Use codegraph_explore first for architecture, symbol lookup, call paths, and pre-edit impact analysis (pass maxFiles: 3 or 4 to avoid output truncation). Background indexing and sync run automatically; if a tool reports that initialization is still in progress, use permitted file reads and searches for now and retry CodeGraph later in this session. If multiple CodeGraph servers are available, use one consistently rather than repeating queries across them. Never claim that indexing succeeded without checking the tool result.`

export const AGY_RULE = `# CodeGraph Bridge

When CodeGraph tools (such as \`codegraph_explore\`) are available and you need to understand repository structure, locate symbols, trace call paths, or check blast radius before editing code, call \`codegraph_explore\` **first** instead of starting with broad grep/search or reading multiple source files.

- **Read-equivalent with structure**: \`codegraph_explore\` returns verbatim, line-numbered source grouped by file along with callers, callees, and blast radius in one call. Use it before \`read_file\` for code exploration; use \`read_file\` directly for non-indexed files (Markdown, JSON, configs, scripts not in the graph) or when you need exact surrounding lines right before an edit.
- **Required \`projectPath\`**: The CodeGraph MCP server is shared across workspaces. Always pass \`projectPath\` as the absolute path of the current workspace's Git root (the directory containing \`.git\`), or the repository the user named.
- **Avoid output truncation**: Pass \`maxFiles: 3\` or \`4\` (instead of the default \`12\`) with focused symbol/file names or a specific question so Antigravity does not truncate the returned source blocks.
- **Cold start & retry**: Initial indexing and incremental sync run in the background (at session start, on first query, and after edits). If a tool reports that background initialization is still in progress, fall back to permitted file-reading and search tools for now and **retry CodeGraph later in the same session**—do not treat a temporary initializing state as permanently unindexed.
- **Fallback & honesty**: If a project is genuinely unindexed/unsupported, or results are insufficient or flagged as stale, fall back to permitted file-reading and search tools. If multiple CodeGraph servers are available, use one consistently. Never claim that indexing succeeded without checking the tool result.
`

/** @param {string[]} roots */
export function buildAgyPrompt(roots = []) {
  const unique = [...new Set(roots.filter((root) => typeof root === "string" && root))]
  if (!unique.length) return AGY_PROMPT
  const list = unique.map((root) => `"${root}"`).join(", ")
  return `${AGY_PROMPT} Current workspace projectPath: ${unique.length === 1 ? `"${unique[0]}"` : list}.`
}
