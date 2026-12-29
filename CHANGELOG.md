# Changelog

## v0.2.0 (2026-12-29)

### Added

- Set `MCTAP_STATS=1` to record usage locally for up to 30 days. Run `mctap stats` to view totals or add `--json` to export them.
- List reusable scripts with `mctap --scripts` and run one with `mctap --script NAME`. Both `--script` and `--run` accept an optional JSON argument through `mctap.args`.
- The `--stats` summary now includes successful calls, script size, execution mode, feature use and a timestamp.

### Changed

- Tool lookups and searches now show compact signatures by default. Add `--full` if you need the full definition or parse schemas in a script.
- If your server is named `stats`, use `mctap -- stats` to list its tools.
