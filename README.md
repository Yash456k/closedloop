# closedloop

`closedloop` runs coding jobs through a worker, deterministic checks, and an
optional independent reviewer. It fails closed: worker output never authorizes
completion, empty changes never pass, and ambiguous reviewer output is failure.

ClosedLoop supports Linux and macOS and requires Node.js 20+.

## Install and run

```sh
npm install --save-dev closedloop
npx closedloop ./closedloop.json
```

Jobs run in order against accumulated content, but each job is judged against a
fresh content-tree snapshot taken when that job starts. Each job's resolved
`isolate` value is honored: isolated jobs run in one run-owned Git worktree;
non-isolated jobs run in the original checkout. ClosedLoop transfers current
content when switching between them. A passing run that used isolation leaves
its final accumulated content in the retained worktree and branch. A failed
isolated worktree is removed unless `--keep` is used; direct-checkout changes
cannot be rolled back. The run stops at the first failure. ClosedLoop never
commits or merges changes.

## Configuration

```json
{
  "repo": ".",
  "defaults": {
    "maxAttempts": 4,
    "timeoutSeconds": 300,
    "isolate": true,
    "verbose": false,
    "contextLimitBytes": 61440,
    "worker": {
      "command": "codex",
      "args": ["exec", "--sandbox", "workspace-write", "{{prompt}}"]
    },
    "reviewer": {
      "command": "codex",
      "args": ["exec", "--sandbox", "read-only", "{{prompt}}"]
    },
    "checks": ["npm run check", "npm test"]
  },
  "jobs": [
    {
      "name": "implementation",
      "task": "Implement the feature described by the API specification.",
      "context": ["docs/api.md", "src/types.ts"],
      "constraints": ["do not modify src/legacy/**"]
    },
    {
      "name": "documentation",
      "task": "Update the public documentation for the implemented feature.",
      "checks": ["npm run check"],
      "reviewer": {
        "command": "codex",
        "args": ["exec", "--sandbox", "read-only", "{{prompt}}"]
      }
    }
  ]
}
```

Values on a job override `defaults`; unset values inherit. Defaults are
`maxAttempts: 3`, `timeoutSeconds: 300`, `isolate: true`, `verbose: false`, and
`contextLimitBytes: 61440` (60 KiB). Context paths are repository-relative.
ClosedLoop reads and size-checks every context file while loading configuration,
before any worker, check, or reviewer command starts. The limit covers the
complete delimited block, including file labels and constraints; it never
truncates. Context and constraints are included in both agent prompts.

Every job needs a worker and an objective decider. A reviewer may be omitted
only when `checks` is non-empty. In that checks-only mode, a non-empty diff and
all checks passing decides success. An empty diff can never pass.

Commands are direct argv execution with `shell:false`. `{{prompt}}` must occupy
one complete worker/reviewer argument. Check strings use a small argv parser;
shell expansion, pipes, redirects, interpolation, and operators are rejected.
All checks run, even after an earlier check fails.

The reviewer's final non-empty line must be `VERDICT: PASS` or `VERDICT: FAIL`,
and it must be the only verdict line. Any trailing output or conflicting verdict
is ambiguous and fails. Nonzero exits, timeouts, malformed output, uncertainty,
and reviewer repository mutation fail the attempt. Three identical failures
within one job end it as `limitCycle`. A diff too large to provide in full is
rejected rather than silently truncated into an incomplete review.

Full final logs are protected under the repository's common Git metadata.
Live append-only NDJSON is stored at
`.git/closedloop/runs/<runId>/events.ndjson`; directories use mode 0700 and
files 0600. Non-verbose job events contain only bounded output/diff heads and
byte counts. `verbose: true` affects only that job.

## Inspecting runs

```sh
closedloop runs
closedloop status [runId]
closedloop watch [runId]
```

Omitting `runId` selects the newest run. `status` is a bounded snapshot and
never watches. `watch` tails live events until the run finishes; an observed
crash ends watch with exit code 4. Each command accepts `--json`; watch then
emits the exact stored NDJSON lines. State is
`finished` when `run_finished` exists, `running` when the stored PID is alive,
and otherwise `crashed`. A hard kill intentionally leaves no `run_finished`.

Normal `--json` execution writes exactly one report object to stdout; progress
and paths stay on stderr.

## Exit codes

| Code | Meaning |
|---:|---|
| 0 | passed |
| 2 | attempts exhausted |
| 3 | repeated-failure limit cycle |
| 4 | aborted, including SIGINT/SIGTERM |
| 5 | configuration or invocation error |

## Migrating from 0.0.2 to 0.1.0

The 0.0.2 flat configuration remains accepted and is wrapped as one job named
`default`. New configurations should move shared keys into `defaults` and put
`task` plus a unique `name` in each `jobs` entry. A reviewer is still valid
without checks; checks without a reviewer are now also valid. A configuration
with neither is rejected.

Flat compatibility example:

```json
{
  "task": "Add a divide function.",
  "repo": ".",
  "worker": { "command": "codex", "args": ["exec", "{{prompt}}"] },
  "reviewer": { "command": "codex", "args": ["exec", "{{prompt}}"] }
}
```

## Credentials and non-goals

Children inherit the caller's environment, but ClosedLoop does not print or
store environment variables. Configure agents with the minimum credentials
they need.

ClosedLoop does not support Windows natively, plugins, strategy systems,
post-run hooks, audit or resume modes, cost tracking, commits, pushes, pull
requests, publishing, deployment, or parallel jobs.
