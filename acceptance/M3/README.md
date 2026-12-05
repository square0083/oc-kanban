# M3 - Dispatch, polling and recovery

## Scope

The core run lifecycle:

- `S3` - moving to `doing` dispatches a worktree/agent within 30 s.
- `S4` - agent callback completes the run (`resultSource=agent`).
- `S5` - poller fallback moves the card to `review` and sets `unverified=true`.
- `S6` - a blocked agent raises attention and keeps polling.
- `S7` - an agent that finishes without changes stays in `doing` with attention.
- `S8` - repeated dispatch creates exactly one active run and one worktree.
- `S9` - project concurrency caps running worktrees and queues the rest.
- `S11` - an unmapped project refuses dispatch with `project_unmapped`.
- `S12` - restart keeps runs, resumes polling, and creates no duplicates.
- `m3.recovery` - a crash during `dispatching` requeues the run (or resumes a known workspace) without a duplicate worktree.
- `m3.adopt-orphan` - a worktree Orca created before the crash is adopted, so the run resumes instead of dispatching a second time.
- `m3.concurrency-limit` - a project at its hard cap refuses a new dispatch and a move to `doing` with `429 concurrency_limited`.
- `m3.adapter-snapshot` - the Orca CLI adapter still parses the JSON captured from a real Orca run (`fixtures/orca-json/`).

## How to run

```bash
node scripts/verify.ts m3
```

Raw output: [`verify.txt`](verify.txt).

## Result

PASS - 13/13 checks, ~1.2 s (Node v26.13.1).

| Check                | Result | Detail                                                   |
| -------------------- | ------ | -------------------------------------------------------- |
| S3                   | PASS   | worktree created in 36 ms (threshold <= 30000 ms)        |
| S4                   | PASS   | run completed by agent                                   |
| S5                   | PASS   | poll inferred review, unverified=true                    |
| S6                   | PASS   | attention set, run still polling                         |
| S7                   | PASS   | stayed in doing, attention raised                        |
| S8                   | PASS   | one run, one worktree                                    |
| S9                   | PASS   | 2 running, 1 queued                                      |
| S11                  | PASS   | dispatch rejected with project_unmapped                  |
| S12                  | PASS   | run persisted, polling resumed, no duplicate             |
| m3.recovery          | PASS   | requeued without duplicate, known workspace resumed      |
| m3.adopt-orphan      | PASS   | adopted ADO-1-orphan-worktree without a second dispatch  |
| m3.concurrency-limit | PASS   | second dispatch and move refused with 429, no card moved |

Polling checks mark runs due explicitly (`nextPollAt=0`) and call one `poller.tick()`, so convergence is demonstrated in one cycle. Production cadence is governed by `ORCA_BOARD_POLL_RUNNING_MS` / `ORCA_BOARD_POLL_BLOCKED_MS`.

## Known issues

- **Crash during `dispatching`.** `recoverInterruptedRuns()` runs at startup: a run with a recorded workspace resumes polling, one without a workspace is requeued. If Orca had already created the worktree but the id was not persisted, the board adopts that worktree (matched by its deterministic `KEY-SEQ-slug` name) and resumes polling on it, instead of asking Orca for a second worktree with the same name. `m3.adopt-orphan` covers the state transition, not a real crash injection.
- S12 asserts no duplicate for the tested restart path; it is not a proof against every crash point.
- See also [`../../README.md`](../../README.md#known-issues-and-risks).
