# closedloop

`closedloop` runs a coding worker, deterministic checks, and an independent
reviewer until the reviewer explicitly passes the on-disk changes or the
attempt limit is reached. Empty changes, invalid verdicts, timeouts, and
crashes fail closed. The worker's report and exit code are diagnostic only.

Linux and macOS. Windows users: use WSL. Node.js 20 or newer is required.

## Install and run

```sh
npm install --save-dev closedloop
npx closedloop ./closedloop.json
```

By default, ClosedLoop creates an isolated Git worktree and branch. A passing
worktree is left in place with uncommitted changes. Commit those changes there,
then run the exact `git merge closedloop/<run-id>` command printed by
ClosedLoop from your normal checkout.

## Configuration

Create `closedloop.json`:

```json
{
  "task": "Add a divide function to src/math.ts with a zero-divisor guard.",
  "repo": ".",
  "maxAttempts": 3,
  "timeoutSeconds": 300,
  "isolate": true,
  "checks": ["npm test", "npm run check"],
  "worker": {
    "command": "codex",
    "args": ["exec", "--sandbox", "workspace-write", "{{prompt}}"]
  },
  "reviewer": {
    "command": "codex",
    "args": ["exec", "--sandbox", "read-only", "{{prompt}}"]
  }
}
```

`repo`, `maxAttempts`, `timeoutSeconds`, and `isolate` default to `.`, `3`,
`300`, and `true`. `checks` is optional.

Commands execute directly, without a shell. In worker and reviewer `args`,
`"{{prompt}}"` must be a complete array element. Check strings are split by a
small argv parser; interpolation, expansion, globbing, pipes, redirects, and
shell operators are not supported. Invalid commands fail closed.

Each attempt runs the worker, captures tracked and untracked changes, rejects
an empty diff, runs checks in order, and only then invokes the reviewer.
Passing checks are necessary but do not decide success. Use `--keep` to
preserve a failed or exhausted isolated worktree.

Use `--json` for agent callers. It writes exactly one JSON result containing
the outcome, attempt count, branch, and timings to stdout; progress remains on
stderr. Full run logs are stored under the repository's common Git metadata,
so they survive failed-worktree cleanup without modifying the user's checkout.

With `"isolate": false`, ClosedLoop works directly in the configured checkout
and refuses to start if it is dirty. To discard all resulting changes:

```sh
git reset --hard && git clean -fd
```

## Verdict protocol

The reviewer must emit a line containing exactly:

```text
VERDICT: PASS
```

or:

```text
VERDICT: FAIL
```

The last valid verdict line wins. A reviewer nonzero exit, timeout, malformed
output, or uncertainty fails the attempt. Reviewer failure output becomes
feedback for the next worker attempt.

## Credentials and logs

ClosedLoop never asks for or stores credentials, but child processes inherit
the full environment and full stdout/stderr/diffs are written to the run log.
Configure worker and reviewer tools accordingly.

## Non-goals

ClosedLoop does not commit, push, open PRs, deploy, or manage cost. It verifies
and stops.

## MIGRATING from 0.0.1 to 0.0.2

The `worker` and `reviewer` string templates are replaced by direct-execution
objects. Change:

```json
"worker": "codex exec --sandbox workspace-write {{prompt}}"
```

to:

```json
"worker": {
  "command": "codex",
  "args": ["exec", "--sandbox", "workspace-write", "{{prompt}}"]
}
```

Make the equivalent change for `reviewer`. Isolation now defaults to enabled;
set `"isolate": false` only when direct edits to a clean checkout are desired.
