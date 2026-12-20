# CodeGraph Bridge for OpenCode, Codex and Antigravity

Use CodeGraph's structural code exploration in OpenCode without manually wiring an MCP server or running the first index. This package supports OpenCode v1/v2 formats, native Codex plugins and a global Antigravity (`agy`) plugin.

[中文](https://github.com/jeffusion/opencode-codegraph-bridge/blob/main/README.zh-CN.md)

[![npm version](https://img.shields.io/npm/v/opencode-codegraph-bridge?logo=npm)](https://www.npmjs.com/package/opencode-codegraph-bridge)
[![npm license](https://img.shields.io/npm/l/opencode-codegraph-bridge)](https://github.com/jeffusion/opencode-codegraph-bridge/blob/main/LICENSE)
[![CI](https://github.com/jeffusion/opencode-codegraph-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/jeffusion/opencode-codegraph-bridge/actions/workflows/ci.yml)

## Why

CodeGraph can answer structural questions that plain text search cannot, but its MCP server and initial index need setup. This plugin performs that setup only for a safe Git project root and otherwise leaves OpenCode alone.

## Features

- Registers the CodeGraph MCP server only when the corresponding v1 or v2 MCP entry is not already configured.
- Builds the first index on demand. Opening a worktree or listing MCP tools does not start a build.
- After successfully injecting the MCP server for a safe Git root, registers session-context guidance using `experimental.chat.system.transform` in v1 and `ctx.session.hook('context')` in v2; the guidance recommends CodeGraph when its tools are available.
- Uses the installed `@colbymchenry/codegraph` dependency (`^1.6.0`), not a global `codegraph` command.
- Ships a self-contained Antigravity (`agy`) global plugin: one shared multi-project MCP server, `SessionStart` background indexing/sync and session guidance across Antigravity CLI, App and IDE.

## Quick start

The installer defaults to the legacy v1 format for backward compatibility. Restart OpenCode after installation:

```sh
npx opencode-codegraph-bridge install
```

To explicitly write a v2 configuration, use:

```sh
npx opencode-codegraph-bridge install --format v2
```

The installer writes the exact package version for this invocation to the standard global OpenCode config directory (`$XDG_CONFIG_HOME/opencode`, or `~/.config/opencode`). It preserves the existing configuration format; if the requested format conflicts with the existing configuration, installation stops and you must resolve the conflict manually. It does not change `AGENTS.md` or MCP configuration.

## Antigravity (`agy`) installation and usage

Have Node.js, npm/npx, Git and the official `agy` CLI on PATH. Install the global plugin once:

```sh
npx opencode-codegraph-bridge install --host agy
```

The installer generates a versioned, self-contained plugin, validates it with `agy plugin validate --strict`, installs it through the official `agy plugin install` command into `~/.gemini/config/plugins/codegraph-bridge`, and confirms version, enabled state and path with `agy plugin list --json`. It never edits `~/.gemini/config/config.json`. Re-running with the same version writes nothing; a higher installed version is never downgraded and a plugin you disabled stays disabled. Update with the same command.

Once installed, the plugin is available to Antigravity CLI, App and IDE (local sessions only; Remote Agents do not run local `stdio` MCP servers). Start a new conversation inside a Git repository:

1. The `SessionStart` hook resolves the safe Git roots of the session's `cwd` / `workspacePaths`, schedules background indexing (first run) or an incremental `codegraph sync` (existing healthy index) for each root without blocking the session, and injects guidance that names the current `projectPath`.
2. The plugin's `codegraph` MCP server is shared across workspaces and answers `initialize` / `tools/list` immediately. Tools accept a `projectPath` argument, so the same server can serve several repositories in one session; `codegraph_explore` is eagerly registered.
3. Cold-start queries for an unindexed project are held by a per-project gate: the server starts that project's background indexing and returns a retryable "still initializing" message without letting the shared upstream session treat it as permanently unindexed. Once indexing finishes, retrying in the same session serves real results without restarting MCP. Because a shared server has no live file watcher, a `PostToolUse` hook schedules throttled background `codegraph sync` after code edits (at most once every 20 seconds per project), and projects with an unhealthy database report a failure instead of being deleted or rebuilt.
4. Ask structural questions the same way as in OpenCode. The plugin guidance recommends passing `maxFiles: 3` or `4` to `codegraph_explore` to avoid host output truncation, and using ordinary file reads for non-indexed files such as Markdown or JSON.

An existing manually configured CodeGraph MCP server is left untouched; if you see duplicate tools, disable one of them in Antigravity's MCP management. To uninstall, run `agy plugin uninstall codegraph-bridge`.

Advanced usage: generate the portable plugin without installing it, or run the stdio MCP server and the background init directly:

```sh
opencode-codegraph-bridge package-agy --output /tmp/codegraph-agy-plugin
opencode-codegraph-bridge mcp --host agy --project /path/to/repository
opencode-codegraph-bridge init --host agy --project /path/to/repository
```

Without `--project`, `mcp --host agy` keeps the caller's working directory and only adopts it as the default project when it already is a safe Git root; otherwise it runs in global multi-project mode where every tool call selects its project through `projectPath`.

## Codex installation and usage

Have Node.js, npm/npx, Git and the official Codex CLI on PATH. Linux validation uses Codex **0.160.0**:

```sh
npx opencode-codegraph-bridge install --host codex
```

The installer generates a versioned local marketplace under `${CODEX_HOME:-~/.codex}/codegraph-bridge/marketplace`, registers it using official `codex plugin marketplace add` and `codex plugin add` commands, then verifies the installed source, version and enabled state. It never directly edits user `config.toml`, `hooks.json` or `AGENTS.md`. Same-version installation performs no writes; newer versions are retained and disabled plugins stay disabled. Conflicting marketplace/plugin sources are preserved and installation stops. Rerun this command with the desired bridge package version to update.

Restart Codex and review/trust the plugin command hooks in CLI `/hooks` to enable automatic guidance. Codex requires review of the exact hook definition; installation does not automatically trust hooks, and changed definitions may require review again. The installer does not bypass this requirement. See the [official hooks documentation](https://learn.chatgpt.com/docs/hooks).

Guidance enters developer context through `SessionStart` (startup/resume/clear/compact) and `SubagentStart` `additionalContext`. The plugin also includes a `codegraph-exploration` skill. Guidance acknowledges background indexing and falls back to permitted file reads/searches when tools or results are unavailable.

The native MCP key is `codegraph_bridge`. A self-contained Node bootstrap runs a fixed bridge version through `npx --yes --prefer-offline`, with a 120-second startup timeout and `required: false`. It creates a separate temporary npm prefix while retaining the session cwd, so npm cannot mistake a same-name/version source checkout for an installed package. It does not require Codex to expand plugin path variables in MCP arguments. CodeGraph remains a **`^1.6.0`** dependency, so fresh npm caches may resolve different versions within that range. The first startup needs npm access for the package and platform dependencies; later startups reuse npm's cache. The session cwd is resolved through Git to a safe repository root, including subdirectories and worktrees. Non-Git directories are not indexed. EOF/SIGTERM/SIGINT clean up the temporary prefix and the bridge's own npm processes, launcher and initialization worker; CodeGraph manages shared daemon lifetime.

Existing manual CodeGraph MCP entries remain untouched. If duplicate tools appear, disable one server in Codex's MCP controls. Guidance recommends consistently using one CodeGraph server.

Advanced stdio entry (protocol-only stdout, diagnostics on stderr):

```sh
opencode-codegraph-bridge mcp --host codex --project /path/to/repository
```

Generate a movable native marketplace without installing it:

```sh
node src/cli.js package-codex --output /tmp/codegraph-codex-marketplace
```

The output directory must be absent or empty. Hook scripts are self-contained and independent of npm cache paths. The generated MCP still fetches the matching bridge version from npm; pre-release tests use a local registry serving the newly packed tarball, never an older published package with the same version. Uninstall using `codex plugin remove codegraph-bridge@codegraph-bridge`, optionally followed by `codex plugin marketplace remove codegraph-bridge`. Generated local files remain available for inspection.

Automated runtime tests cover CLI/app-server loading, MCP calls and actual SessionStart developer context. Unit tests cover resume/clear/compact and SubagentStart output contracts; those events have not each been validated in a real host. Desktop and IDE support depends on their bundled Codex native plugin support; their UI runtime validation is still pending.

## Configuration

OpenCode v1 uses `plugin`; v2 uses `plugins`. Keep the existing format and retain all other entries when adding the bridge.

For v1, an enabled plugin can be a package string; use the tuple form to disable it:

```json
{
  "plugin": [
    ["opencode-codegraph-bridge", { "enabled": false }]
  ]
}
```

For v2, use an object entry; set `options.enabled` to `false` to disable it:

```json
{
  "plugins": [
    { "package": "opencode-codegraph-bridge", "options": { "enabled": false } }
  ]
}
```

The v1 and v2 plugin configuration formats are not interchangeable. No manual `npm install`, global `codegraph` installation, or global `OpenCode/AGENTS.md` entry is required. The plugin gets the project location from OpenCode's context and only indexes a safe Git root; CodeGraph data is stored in that project under `.codegraph` (or the valid `CODEGRAPH_DIR` name you set).

## Usage

Ask normal structural questions, for example:

> Where is authentication middleware registered, and which routes does it protect?

> Trace the call path from this API endpoint to the database write.

If CodeGraph is unavailable or its result is insufficient, OpenCode can still use its ordinary file-reading and text-search tools.

## How it works

1. For a safe Git root, the plugin injects a local CodeGraph MCP server only if one is not already configured, then registers session-context guidance using `experimental.chat.system.transform` in v1 or `ctx.session.hook('context')` in v2. The guidance recommends CodeGraph when its tools are available; registering it does not wait for a healthy index.
2. The first CodeGraph call for the current project uses a healthy index immediately or starts a background build if no index exists. While queued or building, use file search and retry on the same connection. Queries targeting other projects do not trigger a local build.
   OpenCode and Codex sharing a home directory run at most two initial indexing workers at once. Closing a connection cancels its queued work. The concurrency locks in `~/.cache/opencode-codegraph-bridge/` store no source code. Each worktree keeps its own index.
3. The CodeGraph MCP server watches later file changes.

The MCP configuration key differs by OpenCode format: v1 uses `mcp.codegraph` and its `enabled` flag; v2 uses `mcp.servers.codegraph` and its `disabled` flag. For example, a disabled v1 entry is `"mcp": { "codegraph": { "enabled": false } }`; the v2 equivalent is `"mcp": { "servers": { "codegraph": { "disabled": true } } }`. An existing entry, including a disabled one, is never replaced; that configuration owns its own lifecycle.

There are no other plugin options. OpenCode v1/v2 versions may differ in available capabilities; this compatibility statement does not promise support for every v1 subversion.

## Updating

Native Codex installations check the public npm registry's stable `latest` in the background when MCP starts, with a 24-hour cooldown after successful checks. Updates require an enabled, verified bridge-owned plugin, marketplace and MCP entry; disabled, custom, modified or unsafe installations are skipped. The existing installer registers the new version through the official Codex CLI while preserving the current MCP's pinned version and old bundle. Restart Codex to use the update. Checks do not block tool startup; closing the session cancels unfinished updates, and failures leave MCP usable for later retry. Set `CODEGRAPH_BRIDGE_AUTO_UPDATE=0` in the Codex process or MCP environment to opt out. Hook trust is never bypassed; changed definitions may require review in `/hooks`. Versions without this mechanism need one manual `npx --yes opencode-codegraph-bridge@latest install --host codex` upgrade first.

For v1, automatic updating remains source-aware: an update is attempted only when `plugin_origins` provides a trusted, identifiable source; otherwise it is skipped. For v2, automatic updating is limited to a safe Git root. In the background, the plugin checks only the current directory's `opencode.json`/`opencode.jsonc`, `.opencode/opencode.json`/`.opencode/opencode.jsonc`, and the user's XDG config `opencode/opencode.json`/`opencode.jsonc`. Ancestor directories are checked read-only for duplicates. Both versions support the bare package name, `@latest`, or an explicitly pinned stable version; version ranges, other tags, and prereleases are skipped. An eligible v2 entry may be a string or `{ "package": "...", "options": ... }`; other options are preserved. Before updating, the host's `plugin.list` package target must exactly match the package spec string in the disk entry to be written. OpenCode's plugin list must also confirm that this package is the sole active server and its source is a package; local-path sources, automatic discovery, or an unavailable plugin list cause the update to be skipped. At write time, the on-disk entry is checked again, so a user edit while the update is waiting (including a restart) causes it to be skipped. A successful update replaces a bare name or `@latest` with an explicitly pinned stable version. These are conservative checks, not a claim that the exact configuration source of each plugin entry can be determined. Disabled entries, multiple/conflicting matches, opaque file/Git/alias specs, `OPENCODE_CONFIG*` environment overrides, or damaged/symlinked files are also skipped. The two versions do not differ only in config paths: v1 uses `plugin` entries (strings or tuples) and its `plugin_origins` API, while v2 uses `plugins` entries (strings or objects) and the host’s `plugin.list` API. Version lookup uses the public npm `latest` version. Only the configuration file is changed; restart OpenCode for the update to take effect. The CLI's `install --format v2` is a separate installation path and does not change this auto-update behavior.

## Platform notes

CodeGraph's platform-specific runtime is resolved from this package's dependency tree. This bridge is validated on Linux; availability on other systems depends on the corresponding CodeGraph platform package.

## Troubleshooting

| Problem | Check |
| --- | --- |
| No CodeGraph MCP tools | Open the Git project root in OpenCode; an existing `mcp.servers.codegraph` (v2) or `mcp.codegraph` (v1) entry deliberately takes precedence; then check OpenCode logs for a missing CodeGraph dependency. |
| npm mirror returns 404 | Inspect `npm config get registry`, then diagnose the official package explicitly with `npm view opencode-codegraph-bridge version --registry=https://registry.npmjs.org/`. Change your registry only if you intend to. |
| Missing command or exit 127 inside a bridge source worktree | Old launch configurations can mistake the same-name/version checkout for an installed package without a local executable. Use a plugin version with the isolated npm prefix bootstrap. |
| Codex rejects `.codegraph` as a symbolic link | This is the data-directory safety check. Preserve the link and set `CODEGRAPH_DIR=.codegraph-bridge` in the bridge MCP environment to use a real project-local directory with its own index. |
| A new worktree reports no index, but `.codegraph` appears later | The first index is built in a staging directory before the database is published. Use a bridge version with the initialization gate: cold queries report background initialization, and the same MCP connection permits queries once it completes. Initialization failures report their cause; queries for other projects remain under CodeGraph's control. |

## Development

```sh
git clone https://github.com/jeffusion/opencode-codegraph-bridge.git
cd opencode-codegraph-bridge && npm ci
npm run test:unit && npm run test:integration && npm run test:opencode
npm run test:codex && npm run test:codex:pack
npm run test:agy
```

For local development, use the entry form for the OpenCode configuration format in use. In v1, point the plugin entry to `./src/index.js` or the package-root `index.js`. In v2, point `package` at the absolute package directory containing `server.js`. Retain other plugins.

v1 example:

```json
{
  "plugin": ["/absolute/path/opencode-codegraph-bridge/src/index.js"]
}
```

v2 example:

```json
{
  "plugins": [
    { "package": "/absolute/path/opencode-codegraph-bridge" }
  ]
}
```

## Releases

See the [Changelog](https://github.com/jeffusion/opencode-codegraph-bridge/blob/main/CHANGELOG.md), [releases](https://github.com/jeffusion/opencode-codegraph-bridge/releases), and the Chinese [release guide](https://github.com/jeffusion/opencode-codegraph-bridge/blob/main/RELEASING.md).

## Contributing

Open an issue for a bug or proposal, then send a focused PR with relevant tests. Use [Conventional Commits](https://www.conventionalcommits.org/).

## License

[MIT](https://github.com/jeffusion/opencode-codegraph-bridge/blob/main/LICENSE)
