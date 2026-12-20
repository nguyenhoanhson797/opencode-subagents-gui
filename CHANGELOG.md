# Changelog

## [0.2.0] - 2026-12-20

### Changed

- GUI part migrated from the legacy Electron Solid bundle to Psychoscript (`gui/plugin.toml`,
  contract 1.22, `@opencode/plugin` 2.6.6). OpenCode 2.6+ ignores the old `.cjs` bundle — the tab
  and Settings page disappear while the server part keeps loading — so 0.1.x users on OpenCode
  2.6+ must update to this release. The first run asks you to approve the `server-rpc` and
  `server-write` capabilities (the window reads the effective agent/model lists and stops runs
  through the server API; agent files still go through the plugin's own RPC on the server part).
- The GUI ships as TypeScript source in `gui/` (Desktop strips types on load); the build now
  compiles only the server part. No Solid, Vite or Effect dependencies remain, and the old
  `preview/` dev harness (which rendered the Solid components) is removed.
- The live tracker now reads child sessions from the sessions Desktop already holds (there is no
  per-session outcome in the new API: a row reads running, failed or done from its busy/error
  state and activity), and **Stop** uses the server's session abort endpoint.
- The side-panel tab is offered once, through the panel's own launcher in the "+" menu and New
  tab view.

The server part (`src/server/**`, `src/rpc.ts`, `src/types.ts`) is unchanged.

## [0.1.0] - 2026-11-19

First release.

### Added

- Settings › Subagents page with project, global, built-in and config-defined agents.
- Create, edit, delete and override Markdown agent files.
- Model picker with provider groups and variants, or inherit the parent session model.
- Advanced agent fields: mode, steps, color, hidden, disabled, permissions, request headers and
  request body.
- Side panel tracker for child subagent sessions with status, model, tokens, cost, elapsed time,
  open and stop actions.
- Settings for the tracker tab, default scope, live refresh and hidden agents.
- Settings page shows the resolved global and project agents folders.
- One-command installers (`install.ps1`, `install.sh`) that place the built plugin in the global
  OpenCode plugin folder, so no config edit is needed.
- Tag-driven release workflow: GitHub release with the built plugin and installers, plus npm
  publish when `NPM_TOKEN` is set.
