# Migrating from closedloop 0.1.0 to 0.2.0

Version 0.2.0 removes reviewer verdict parsing from stdout. This is an intentional breaking change.

## What changed

In 0.1.0, the reviewer ended its final response with a line such as:

```text
VERDICT: PASS
```

In 0.2.0, stdout is diagnostic only. The reviewer must write `verdict.json` into the output directory given in its generated step contract:

```json
{ "verdict": "pass" }
```

A failure may include feedback:

```json
{ "verdict": "fail", "feedback": "Add a regression test for the timeout path." }
```

Missing files, malformed JSON, non-string feedback, and any verdict other than the exact lowercase string `"pass"` fail closed.

## Reviewer prompt: before

```text
Review the repository changes against the task.
Explain any problems.
End your response with exactly one final line:
VERDICT: PASS or VERDICT: FAIL
```

## Reviewer prompt: after

```text
Review the repository changes against the task and step inputs.
The ClosedLoop step contract gives you an absolute out/ directory.
Write exactly one JSON object to out/verdict.json:
{ "verdict": "pass" | "fail", "feedback"?: string }
Use "fail" for uncertainty. Your stdout is diagnostic only.
```

The reviewer command must permit writing to its assigned `out/` directory. For `codex exec`, ClosedLoop adds the dynamic output directory with `--add-dir` and selects `workspace-write` when the command did not specify a sandbox. An explicit `read-only` choice is preserved and therefore cannot produce a verdict file.

## JSON configuration

The `defaults`/`jobs` structure and the v0.1.0 flat-config compatibility wrapper remain supported. Worker and reviewer command argv still use exact whole-element `{{prompt}}` replacement.

No new JSON key is required. The generated reviewer prompt supplies the verdict-file contract, but custom reviewer instructions should be updated so the model follows it reliably.

## Library migration

The old exported bespoke `loop(options)` runner and `parseVerdict()` are gone. Compose the same lifecycle from package blocks:

```ts
import { agent, loop, run, seq, verdictPassed } from "closedloop";

const workflow = loop({
  body: seq([run(agent("worker", workerCommand)), run(agent("reviewer", reviewerCommand))]),
  until: verdictPassed(),
  max: 3,
});
```

Use `execute(workflow, { task, worktree })` to start a library workflow. The JSON CLI builds and executes these same primitives internally.

## Tests changed from 0.1.0

Only assertions tied to the removed stdout protocol changed in the existing loop suite:

- “fails closed when reviewer output has no verdict” now checks a missing `verdict.json`.
- the multiple/trailing stdout-verdict parser tests now check malformed and non-exact verdict files.
- reviewer-crash feedback no longer includes reviewer stdout because stdout cannot influence termination evidence.

Existing CLI fakes now write `out/verdict.json` instead of printing `VERDICT:`. Their expected outcomes, exit codes, isolation behavior, event lifecycle, and cleanup behavior are unchanged.
