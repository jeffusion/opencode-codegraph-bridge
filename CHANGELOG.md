# Changelog

## [0.10.1](https://github.com/jeffusion/opencode-codegraph-bridge/compare/v0.10.0...v0.10.1) (2026-12-20)


### Bug Fixes

* **agy:** resolve runtime before cold-start SessionStart init ([9c31627](https://github.com/jeffusion/opencode-codegraph-bridge/commit/9c31627623d997ec9dbbf829a97fb227a65453d3))

## [0.10.0](https://github.com/jeffusion/opencode-codegraph-bridge/compare/v0.9.0...v0.10.0) (2026-12-20)


### Features

* **agy:** add cold-start indexing gate, post-edit sync, and stronger guidance ([68dba07](https://github.com/jeffusion/opencode-codegraph-bridge/commit/68dba070f9f29eaea597c7194bf6c120ffc4a018))
* **agy:** add global Antigravity plugin support ([49acac2](https://github.com/jeffusion/opencode-codegraph-bridge/commit/49acac282ba457435b2127170996cca30e4cb691))

## [0.9.0](https://github.com/jeffusion/opencode-codegraph-bridge/compare/v0.8.0...v0.9.0) (2026-12-16)


### Features

* **indexing:** defer initial builds until first query and limit concurrency across hosts ([cfdb6eb](https://github.com/jeffusion/opencode-codegraph-bridge/commit/cfdb6eb16addd61fd88aba896e4a60d0471161a2))

## [0.8.0](https://github.com/jeffusion/opencode-codegraph-bridge/compare/v0.7.2...v0.8.0) (2026-10-14)


### Features

* **codex:** add background native plugin updates ([c3acf6a](https://github.com/jeffusion/opencode-codegraph-bridge/commit/c3acf6a9a8815c81967718c64f84b4505928d3ed))

## [0.7.2](https://github.com/jeffusion/opencode-codegraph-bridge/compare/v0.7.1...v0.7.2) (2026-10-14)


### Bug Fixes

* **codex:** keep cold-start indexing queries retryable ([8c4e06b](https://github.com/jeffusion/opencode-codegraph-bridge/commit/8c4e06b719862c1f1099dc2be3b8b56009688a45))

## [0.7.1](https://github.com/jeffusion/opencode-codegraph-bridge/compare/v0.7.0...v0.7.1) (2026-10-07)


### Bug Fixes

* **codex:** isolate npm resolution for MCP startup ([bc7ca32](https://github.com/jeffusion/opencode-codegraph-bridge/commit/bc7ca324724d337731c26cc6be40e0e880573593))

## [0.7.0](https://github.com/jeffusion/opencode-codegraph-bridge/compare/v0.6.1...v0.7.0) (2026-10-06)


### Features

* **codex:** add native CodeGraph plugin support ([21c8ad6](https://github.com/jeffusion/opencode-codegraph-bridge/commit/21c8ad6369c7331e2a751b418567d54cc4304e6d))

## [0.6.1](https://github.com/jeffusion/opencode-codegraph-bridge/compare/v0.6.0...v0.6.1) (2026-09-24)


### Bug Fixes

* **ci:** dispatch checks for release PRs from action outputs ([57189b3](https://github.com/jeffusion/opencode-codegraph-bridge/commit/57189b3284289c1928a8a50e46d6d5e07e4d39b7))
* **ci:** use GitHub App for release PR checks ([7a7b0fd](https://github.com/jeffusion/opencode-codegraph-bridge/commit/7a7b0fdda125c6f43f1b7fda891904985633b50f))
* **test:** snapshot isolated symlink targets ([7330ddb](https://github.com/jeffusion/opencode-codegraph-bridge/commit/7330ddb1ef9b3aabfdfe45d72684b14660d1b262))

## [0.6.0](https://github.com/jeffusion/opencode-codegraph-bridge/compare/v0.5.0...v0.6.0) (2026-09-24)


### Features

* **plugin:** auto-update v2 plugin versions safely ([4b9245b](https://github.com/jeffusion/opencode-codegraph-bridge/commit/4b9245bc521522c2e5d39530a384e3a805c76ea3))

## [0.5.0](https://github.com/jeffusion/opencode-codegraph-bridge/compare/v0.4.2...v0.5.0) (2026-09-24)


### Features

* **plugin:** support OpenCode v1 and v2 ([85f1359](https://github.com/jeffusion/opencode-codegraph-bridge/commit/85f13591907971486eaf3e6c3248e36c9cb768e2))

## [0.4.2](https://github.com/jeffusion/opencode-codegraph-bridge/compare/v0.4.1...v0.4.2) (2026-09-18)


### Bug Fixes

* skip CodeGraph MCP outside safe Git roots ([414391d](https://github.com/jeffusion/opencode-codegraph-bridge/commit/414391de578732674d26918f06a860431d4572e8))

## [0.4.1](https://github.com/jeffusion/opencode-codegraph-bridge/compare/v0.4.0...v0.4.1) (2026-09-07)


### Bug Fixes

* use rootless per-project MCP launcher across restarts ([12a8728](https://github.com/jeffusion/opencode-codegraph-bridge/commit/12a87289d936eb1fda42df19bf180e598c7c058a))

## [0.4.0](https://github.com/jeffusion/opencode-codegraph-bridge/compare/v0.3.1...v0.4.0) (2026-09-07)


### Features

* add install command and simplify update notice ([93fcd30](https://github.com/jeffusion/opencode-codegraph-bridge/commit/93fcd30ba3f9f1b66b9bcfc3b2ec716e0c7d410e))

## [0.3.1](https://github.com/jeffusion/opencode-codegraph-bridge/compare/v0.3.0...v0.3.1) (2026-09-07)


### Bug Fixes

* identify plugin in update notification ([d5bba84](https://github.com/jeffusion/opencode-codegraph-bridge/commit/d5bba8463af7061c10778179f5dac2702c487d50))

## [0.3.0](https://github.com/jeffusion/opencode-codegraph-bridge/compare/v0.2.1...v0.3.0) (2026-09-07)


### Features

* notify when plugin updates are ready ([14d6007](https://github.com/jeffusion/opencode-codegraph-bridge/commit/14d600762b15a23540dc8bce2e1f74fdb35ae06f))

## [0.2.1](https://github.com/jeffusion/opencode-codegraph-bridge/compare/v0.2.0...v0.2.1) (2026-09-07)


### Bug Fixes

* **test:** decouple updater fixtures from package version ([5ff49fb](https://github.com/jeffusion/opencode-codegraph-bridge/commit/5ff49fba7236b56346cfbaa1a26efced201165b3))

## [0.2.0](https://github.com/jeffusion/opencode-codegraph-bridge/compare/v0.1.1...v0.2.0) (2026-09-07)


### Features

* update plugin version automatically on startup ([c3293c8](https://github.com/jeffusion/opencode-codegraph-bridge/commit/c3293c834d327ba406ac4feadfbf6d896f2da556))

## [0.1.1](https://github.com/jeffusion/opencode-codegraph-bridge/compare/v0.1.0...v0.1.1) (2026-09-07)


### Bug Fixes

* align injected guidance with CodeGraph exploration workflow ([03841bd](https://github.com/jeffusion/opencode-codegraph-bridge/commit/03841bd5f613dfcf7a9568e7283ab8c398d51c7b))

## 0.1.0 (2026-09-07)


### Features

* add CodeGraph bridge with CI and npm release workflow ([85df0cd](https://github.com/jeffusion/opencode-codegraph-bridge/commit/85df0cd4e7c00befe7ba16433c505969e904e95d))


### Bug Fixes

* **ci:** honor release manifest and await smoke cleanup ([e5e8041](https://github.com/jeffusion/opencode-codegraph-bridge/commit/e5e80417524ca562dc314db2e6315c2214d30709))
