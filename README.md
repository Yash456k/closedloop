# closedloop

`closedloop` is a small TypeScript CLI that lets a worker attempt a code task and asks an independent reviewer to inspect the actual changes on disk. Only a parseable reviewer verdict can accept the work; worker output and exit status are retained for debugging but never decide success. Failed review feedback is added to the next worker prompt until review passes or the configured attempt limit is exhausted.

## Install

Node.js 20 or newer is required.

```sh
npm install
npm run build
npm link
```

Run it from a clean Git working tree:

```sh
closedloop ./closedloop.json
```

## Configuration

Create a complete `closedloop.json`:

```json
{
  "task": "Add a divide function to src/math.ts with a zero-divisor guard.",
  "repo": ".",
  "maxAttempts": 3,
  "timeoutSeconds": 300,
  "worker": "codex exec --sandbox workspace-write {{prompt}}",
  "reviewer": "codex exec {{prompt}}"
}
```

`repo`, `maxAttempts`, and `timeoutSeconds` default to `.`, `3`, and `300`. The `{{prompt}}` placeholder is replaced with a safely shell-quoted prompt, so it must appear as an unquoted standalone token exactly as shown above. The configured repository must be a clean Git working tree before a run starts.

Each attempt runs the worker, captures all tracked and untracked changes, and gives that diff to the reviewer. Logs are written to `.closedloop/run-<timestamp>.json`. A passed run exits 0; exhausted, aborted, invalid, and unsafe runs exit 1.

## Verdict protocol

The reviewer must end its stdout with one of:

```text
VERDICT: PASS
```

```text
VERDICT: FAIL
```

When multiple valid verdict lines appear, the last one wins. Missing or malformed verdicts, reviewer crashes or timeouts, and empty diffs all fail closed. On failure, reviewer stdout with verdict lines removed becomes feedback for the next worker attempt.

## What this does not do yet

- Git worktrees or workspace isolation beyond the clean-tree check
- Resume after a crash or persist state between runs
- Cost or token tracking
- Parallel or concurrent runs
- A plugin system, adapter registry, event bus, or dependency injection
- A web server, HTTP API, or TUI
- Streaming reviewer output
- Retry-on-transient-error logic
- Structured output schemas beyond the `VERDICT:` line
- Built-in support for tools other than the commands placed in the config
