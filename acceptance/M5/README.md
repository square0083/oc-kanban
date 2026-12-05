# M5 - Security and CLI

## Scope

- `S14` - missing/invalid tokens return `401`; non-loopback binds are refused unless explicitly overridden.
- `m5.cli` - the CLI entrypoint starts and `--help` includes the board name and `doctor`.
- `m5.doctor-offline` - `doctor` still produces an environment report (and exits `2`) when the board is not running.

Soak is a separate script because a 24 h run is too long for the milestone gate: `pnpm soak` (short) and `SOAK_MINUTES=1440 pnpm soak` (24 h). It checks for failed requests, duplicate active runs, future poll leases and heap growth after warm-up, and it also exercises the run cancel path. See [`soak.txt`](soak.txt) for a recorded short run.

## How to run

```bash
node scripts/verify.ts m5
```

Raw output: [`verify.txt`](verify.txt).

## Result

PASS - 3/3 checks, ~0.9 s (Node v26.13.1).

| Check             | Result       | Detail                                                                                                  |
| ----------------- | ------------ | ------------------------------------------------------------------------------------------------------- |
| S14               | PASS         | 401 without a valid token, non-loopback bind rejected                                                   |
| m5.cli            | PASS         | CLI help ok                                                                                             |
| m5.doctor-offline | PASS         | offline report produced                                                                                 |
| soak              | PASS (short) | [soak.txt](soak.txt): 225 tasks, 0 errors, 0 duplicate runs, 0 future leases, heap +4.65% after warm-up |

The table above is the recorded output of `node scripts/verify.ts m5`; the checks
themselves are unchanged. `m5.doctor-offline` only asserts that the offline
report contains the `token` and `server` checks and that it fails without a
running board, so it stays green while the report gets more accurate.

## Known issues

- The `--version`/`-v` flag handling is fixed: both flags print the version
  (`0.1.0`) instead of the help text. `--version`/`-v` are parsed as boolean
  flags, so they no longer swallow the next argument. Covered by
  `tests/cli.test.ts`; `m5.cli` itself still only exercises `--help`.
- The offline doctor report resolves the web build with the same
  `resolveWebDist()` lookup as the server (`src/server/webdist.ts`), so a built
  `web/dist` is no longer reported as `web/dist not built`. The `web` check is
  informational (`required: false`) and does not change the exit code.
- `S14` does not test token rotation; that is covered operationally in `docs/RUNBOOK.md`.
- See [`../../README.md`](../../README.md#known-issues-and-risks).
