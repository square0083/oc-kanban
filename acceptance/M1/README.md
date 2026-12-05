# M1 - Board and multi-project isolation

## Scope

- `S1` - an agent-created card is immediately visible with `KEY-1` (asserts <= 1 s).
- `S2` - a human move is visible to a second client (asserts <= 1 s).
- `S10` - project filters stay isolated while the aggregate list includes both projects.

## How to run

```bash
node scripts/verify.ts m1
```

Raw output: [`verify.txt`](verify.txt).

## Result

PASS - 3/3 checks, ~0.3 s (Node v26.13.1).

| Check | Result | Detail                                                   |
| ----- | ------ | -------------------------------------------------------- |
| S1    | PASS   | AGT-1 visible in 18 ms (threshold <= 1000 ms)            |
| S2    | PASS   | second client saw `todo` in 12 ms (threshold <= 1000 ms) |
| S10   | PASS   | AAA-1 and BBB-1 isolated; aggregate has both             |

Timings are measured through the real HTTP API against SQLite, but with the fake Orca adapter (no external Orca latency). The assertions are the authoritative thresholds.

## Known issues

No M1-specific failures. See [`../../README.md`](../../README.md#known-issues-and-risks).
