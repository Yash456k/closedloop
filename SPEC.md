# Historical closedloop v0.1.0 build specification

> This document records the pre-v0.2.0 contract. Version 0.2.0 replaces stdout verdicts with `out/verdict.json`; see [MIGRATING.md](MIGRATING.md) and the current README.

You are building v1 of `closedloop`, a small TypeScript CLI. Read this whole
document before writing code. Where this spec is explicit, follow it exactly.
Where it is silent, prefer the simpler option.

---

## 1. What it does

A worker agent does a task. A reviewer agent independently inspects the actual
changes on disk and returns a verdict. If the verdict is FAIL, the loop runs
again with the reviewer's feedback appended. Only the reviewer's verdict can
end the run successfully.

The core rule, which must hold everywhere in the code:

> **The worker's own report is never used to decide whether the task is done.**

The worker's exit code and output are recorded in the log for debugging. They
must never influence the accept/reject decision. The only inputs to that
decision are the reviewer's verdict and the collected evidence.

### The loop

1. Load and validate config.
2. Refuse to start if the git working tree is dirty (see §6).
3. For each attempt, up to `maxAttempts`:
   a. Run the worker command with the current prompt.
   b. Collect evidence: the git diff of everything that changed, including
      untracked files.
   c. If there is no diff at all, that is an automatic FAIL with the feedback
      "no changes were made" — do not call the reviewer.
   d. Run the reviewer command with a prompt containing the task and the diff.
   e. Parse the verdict from the reviewer's stdout.
   f. PASS → stop, outcome `passed`. FAIL → append feedback to the prompt and
      continue.
4. If attempts run out, outcome is `exhausted`.
5. Write a JSON log of every attempt to `.closedloop/run-<timestamp>.json`.
6. Exit 0 only on `passed`. Any other outcome exits 1.

---

## 2. Config

A JSON file, default path `./closedloop.json`, overridable as the first CLI arg.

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

- `{{prompt}}` is substituted with the shell-quoted prompt. Single quotes inside
  the prompt must be escaped so the shell cannot break or inject.
- `repo` is resolved to an absolute path and used as the working directory for
  every command.
- Validate the whole config with Zod at load time. A bad config must fail
  immediately with a readable message naming the offending field — never
  halfway through attempt two.
- Defaults: `maxAttempts` 3, `timeoutSeconds` 300, `repo` ".".

**Why the reviewer command has no sandbox flag:** `codex exec` defaults to a
read-only sandbox. The reviewer therefore cannot edit files even if it decides
it wants to. Do not add write permissions to the reviewer command. This is a
deliberate safety property, not an oversight.

---

## 3. The verdict protocol

The reviewer prompt must instruct the reviewer to end its reply with a line of
exactly this form:

```
VERDICT: PASS
```

or

```
VERDICT: FAIL
```

Parsing rules:

- Search the reviewer's **stdout** for lines matching `/^VERDICT:\s*(PASS|FAIL)\s*$/m`.
- If several match, the **last** one wins.
- **If no line matches, treat it as FAIL** with feedback noting that the
  reviewer produced no parseable verdict.
- On FAIL, the feedback is the reviewer's full stdout with the verdict line
  stripped.

This is a **fail-closed** system. Any ambiguity — unparseable output, a crashed
reviewer, a timeout, an empty diff — resolves to FAIL, never PASS. There must be
no code path where something unexpected results in acceptance.

---

## 4. Structure

Keep it flat. Six files, no subdirectories under `src/`.

```
src/
  config.ts     Zod schema, load and validate
  sh.ts         run a shell command; capture stdout/stderr/exit; enforce timeout
  evidence.ts   collect the git diff
  runner.ts     the Runner interface + the command-based implementation
  loop.ts       the loop; pure orchestration
  cli.ts        arg parsing, entry point, log writing, process exit code
test/
  *.test.ts
```

`loop.ts` must not import `node:child_process` and must not know what Codex is.
It takes runners as arguments. This is what makes it testable and what lets a
non-CLI runner be added later without touching it.

### Interfaces to define

```ts
export interface RunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
}

/** Anything that can be given a prompt and produce output. */
export interface Runner {
  readonly name: string;
  run(prompt: string, cwd: string, timeoutMs: number): Promise<RunResult>;
}

export type Verdict =
  | { kind: "pass" }
  | { kind: "fail"; feedback: string };

export type Outcome =
  | { kind: "passed"; attempts: Attempt[] }
  | { kind: "exhausted"; attempts: Attempt[] }
  | { kind: "aborted"; reason: string; attempts: Attempt[] };

export interface Attempt {
  n: number;
  prompt: string;
  worker: RunResult;
  diff: string;
  reviewer: RunResult | null;   // null when we skipped review (empty diff)
  verdict: Verdict;
}
```

Build exactly **one** implementation of `Runner`: `commandRunner(name, template)`,
which shells out. The interface exists so a future SDK-based or HTTP-based
runner slots in without changing `loop.ts`. Do not build those now.

---

## 5. Error handling style

- `sh()` never throws. It returns a `RunResult` describing what happened,
  including for spawn failures and timeouts.
- Timeouts kill the child with SIGKILL and set `timedOut: true`.
- The only place that throws is config loading, and only before the loop starts.
- No unhandled rejections. `cli.ts` wraps everything and exits with a code.

---

## 6. Safety rules

- **Refuse to run if `git status --porcelain` is non-empty.** Print a message
  telling the user to commit or stash first. This is the whole v1 safety story:
  the user can always `git reset --hard` to undo a bad run. Do not add a
  `--force` flag.
- **Refuse to run if `repo` is not inside a git repository.**
- Collect the diff with `git add -A --intent-to-add` followed by
  `git diff` so that newly created files appear. Do not actually stage content.
- Truncate the diff to a sane size (say 100 KB) before putting it in the
  reviewer prompt, and note in the prompt when truncation happened.
- Never log or print environment variables. API keys come from the user's
  existing environment; the tool never reads, stores, or forwards them.

---

## 7. Testing

Use **vitest**. Tests must not call any real AI tool, must not touch the
network, and must run in under five seconds.

Write fake runners as plain objects implementing `Runner` — no shell scripts, no
subprocesses, just functions returning canned `RunResult`s.

Required tests:

1. **The central one.** A worker that exits 0 but changes nothing → outcome is
   never `passed`. This test encodes the entire premise of the project; if it is
   deleted the project is pointless.
2. A reviewer returning `VERDICT: PASS` → outcome `passed`, exit code 0.
3. A reviewer returning FAIL twice then PASS → outcome `passed` after exactly 3
   attempts.
4. A reviewer that always FAILs → outcome `exhausted` after exactly
   `maxAttempts` attempts, not more, not fewer.
5. Reviewer output with no `VERDICT:` line → treated as fail, not pass.
6. Reviewer output containing both PASS and FAIL lines → the last one wins.
7. Feedback from a failed attempt appears in the next attempt's prompt.
8. A worker that times out → recorded as `timedOut`, does not crash the loop.
9. Config validation: missing `task` and a negative `maxAttempts` both produce
   clear errors before any command runs.
10. Prompt substitution: a task containing a single quote does not break the
    generated shell command.

---

## 8. Out of scope for v1

Do not build any of these. If you think one is needed, leave a `TODO` comment
and move on.

- git worktrees or any workspace isolation beyond the clean-tree check
- resume after crash, or any persisted state between runs
- cost or token tracking
- parallel or concurrent runs
- a plugin system, adapter registry, event bus, or dependency injection
- a web server, HTTP API, or TUI
- streaming reviewer output
- retry-on-transient-error logic
- structured output schemas beyond the `VERDICT:` line
- support for any tool other than whatever the user puts in the config

---

## 9. Constraints

- TypeScript, strict mode, `noEmit` typecheck must pass clean.
- Node 20+. ESM (`"type": "module"`).
- Runtime dependencies: **zod only.** Dev dependencies: typescript, tsx, vitest,
  @types/node. Nothing else without asking.
- Total `src/` under 500 lines. If it grows past that, something in §8 crept in.
- No classes unless there is genuine mutable state. Prefer functions returning
  plain objects.
- Every exported function and interface gets a one-line comment saying what it
  is for, not what it does.

---

## 10. Definition of done

v1 ships when **all** of these are true. Each is checkable; none is a judgement
call.

1. `npm run check` (`tsc --noEmit`) passes with zero errors.
2. `npm test` passes, with all ten tests from §7 present and green.
3. `npm run build` produces `dist/`, and `node dist/cli.js --help` works.
4. On a scratch git repo containing a deliberately failing task, running the
   real thing against Codex completes a full fail → feedback → pass cycle, and
   the JSON log shows at least two attempts.
5. The same scratch repo, with an impossible task, ends in `exhausted` with exit
   code 1 after exactly `maxAttempts` attempts.
6. `README.md` contains: what it is in three sentences, install steps, a
   complete working `closedloop.json` example, the `VERDICT:` protocol, and an
   explicit "what this does not do yet" section listing §8.
7. A fresh `git clone` followed by `npm install && npm test` works with no other
   setup.
8. GitHub Actions workflow runs typecheck and tests on push, and is green.
9. `LICENSE` (MIT) and `.gitignore` (`node_modules/`, `dist/`, `.closedloop/`)
   are present.
10. No secrets, API keys, or personal paths anywhere in the repo history.

---

## 11. Repo and release notes

The repository is **public** from the first commit. Write every commit message
and comment on that assumption.

`package.json` needs, for npm publishing to work:

```json
{
  "name": "closedloop",
  "version": "0.0.1",
  "description": "...",
  "type": "module",
  "bin": { "closedloop": "./dist/cli.js" },
  "main": "./dist/index.js",
  "types": "./dist/index.d.ts",
  "files": ["dist"],
  "repository": { "type": "git", "url": "git+https://github.com/<user>/closedloop.git" },
  "license": "MIT",
  "engines": { "node": ">=20" }
}
```

- `files: ["dist"]` keeps `src/` and `test/` out of the published tarball.
- `cli.ts` must start with `#!/usr/bin/env node`.
- `prepublishOnly` should run build, typecheck, and tests, so a broken version
  cannot be published by accident.
- Do not publish. Leave that to the human.

Also add `src/index.ts` exporting the public types and the `loop` function, so
the package works as a library as well as a CLI.
