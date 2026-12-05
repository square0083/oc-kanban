# M0 - Foundation

## Scope

Proves the server boots and the basic data model works end to end:

- `health` - `GET /healthz` reports the board.
- `m0.keys` - two projects get independent `KEY-1` sequences (`PAY-1`, `API-1`) and a card can move.
- `m0.sync` - `POST /api/projects/:ref/sync` maps an unmapped project to the fake Orca repo.
- `m0.migrations` - the schema migrates up, down and up again on a scratch database (the harness data stays intact).
- `m0.doctor` - `GET /api/doctor` returns environment checks.
- `S14` - missing/wrong bearer tokens return `401`; a non-loopback bind is refused.

## How to run

```bash
node scripts/verify.ts m0
```

Raw output: [`verify.txt`](verify.txt).

## Result

PASS - 6/6 checks, ~0.4 s (Node v26.13.1).

| Check         | Result | Detail                                                |
| ------------- | ------ | ----------------------------------------------------- |
| health        | PASS   | healthz ok                                            |
| m0.keys       | PASS   | PAY-1 and API-1 created, PAY-1 moved                  |
| m0.sync       | PASS   | mapped to fake-repo                                   |
| m0.migrations | PASS   | schema v2, rolled back and upgraded again             |
| m0.doctor     | PASS   | 6 checks                                              |
| S14           | PASS   | 401 without a valid token, non-loopback bind rejected |

## Known issues

No M0-specific failures. The `--version` flag and `dispatching` crash recovery are now fixed and covered by `m5.cli` / `m3.recovery`. See the global notes in [`../../README.md`](../../README.md#known-issues-and-risks).
