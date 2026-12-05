# M4 - GitHub sync

## Scope

- `S13` - repeated GitHub `issues` webhooks create one task, update the same task on close, and do not loop.
- `m4.hmac` - with a configured secret, unsigned requests return `403` and a valid `X-Hub-Signature-256` returns `202`.
- `m4.pr-link` - a PR URL found by `gh pr list` in the run worktree is stored on the task (`prUrl`) with a `pr.linked` activity.
- `m4.issue-sync` - moving a linked GitHub task to `done` calls `gh issue close`; moving it back to `review` calls `gh issue reopen`.

The check posts the same opened payload three times and the same closed payload three times, then asserts there is exactly one task and that it is `done`. It also exercises the `external_links` idempotency key (`<full_name>#<issue.number>`).

## How to run

```bash
node scripts/verify.ts m4
```

Raw output: [`verify.txt`](verify.txt).

## Result

PASS - 4/4 checks, ~0.5 s (Node v26.13.1).

| Check         | Result | Detail                                       |
| ------------- | ------ | -------------------------------------------- |
| S13           | PASS   | one task, no loop                            |
| m4.hmac       | PASS   | 403 without signature, 202 with a valid HMAC |
| m4.pr-link    | PASS   | PR url stored on the task                    |
| m4.issue-sync | PASS   | gh issue close then reopen, no loop          |

## Known issues

- HMAC is optional: without `ORCA_BOARD_WEBHOOK_SECRET` any local process that can reach the port may post issues. The signed path is covered by `m4.hmac`; set a secret in production.
- See [`../../README.md`](../../README.md#known-issues-and-risks).
