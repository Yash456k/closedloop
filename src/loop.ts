import type { Evidence } from "./evidence.js";
import type { RunResult, Runner } from "./runner.js";

/** A reviewer's fail-closed decision on an attempt. */
export type Verdict =
  | { kind: "pass" }
  | { kind: "fail"; feedback: string };

/** One complete worker and optional reviewer iteration. */
export interface Attempt {
  n: number;
  prompt: string;
  worker: RunResult;
  diff: string;
  postReviewDiff?: string;
  checks: { command: string; result: RunResult }[];
  reviewer: RunResult | null;
  verdict: Verdict;
}

/** Final state of a closed loop run. */
export type Outcome =
  | { kind: "passed"; attempts: Attempt[] }
  | { kind: "exhausted"; attempts: Attempt[] }
  | { kind: "aborted"; reason: string; attempts: Attempt[] };

/** Inputs needed to orchestrate a closed loop independently of the CLI. */
export interface LoopOptions {
  task: string;
  repo: string;
  maxAttempts: number;
  timeoutMs: number;
  worker: Runner;
  reviewer: Runner;
  checks?: Runner[];
  collectEvidence: (repo: string) => Promise<Evidence>;
}

const verdictPattern = /^VERDICT:\s*(PASS|FAIL)\s*$/gm;
const maxReviewerDiffBytes = 100 * 1024;

function stripVerdictLines(stdout: string): string {
  return stdout.replace(/^VERDICT:\s*(PASS|FAIL)\s*$(?:\r?\n)?/gm, "").trim();
}

/** Provides the fail-closed decision encoded in reviewer output. */
export function parseVerdict(stdout: string): Verdict {
  const matches = [...stdout.matchAll(verdictPattern)];
  const last = matches.at(-1);
  if (!last) {
    const output = stripVerdictLines(stdout);
    return {
      kind: "fail",
      feedback: ["reviewer produced no parseable verdict", output].filter(Boolean).join("\n\n"),
    };
  }
  if (last[1] === "PASS") return { kind: "pass" };
  return { kind: "fail", feedback: stripVerdictLines(stdout) };
}

function reviewerDiff(diff: string): { text: string; truncated: boolean } {
  const bytes = Buffer.from(diff);
  if (bytes.length <= maxReviewerDiffBytes) return { text: diff, truncated: false };
  return { text: bytes.subarray(0, maxReviewerDiffBytes).toString("utf8"), truncated: true };
}

function reviewerPrompt(task: string, diff: string, truncated: boolean): string {
  return [
    "Independently review the actual changes below against the task.",
    "End your reply with exactly one line: VERDICT: PASS or VERDICT: FAIL",
    "Use FAIL for any uncertainty. On failure, explain what the worker must fix.",
    `Task:\n${task}`,
    `Diff${truncated ? " (truncated to 100 KB)" : ""}:\n${diff}`,
  ].join("\n\n");
}

/** Provides the portable worker-reviewer completion loop. */
export async function loop(options: LoopOptions): Promise<Outcome> {
  const attempts: Attempt[] = [];
  let prompt = options.task;
  for (let n = 1; n <= options.maxAttempts; n += 1) {
    const worker = await options.worker.run(prompt, options.repo, options.timeoutMs);
    const evidence = await options.collectEvidence(options.repo);
    if (worker.timedOut || worker.exitCode === null) {
      const feedback = worker.timedOut ? "worker timed out" : "worker crashed";
      attempts.push({
        n, prompt, worker, diff: evidence.diff, checks: [], reviewer: null,
        verdict: { kind: "fail", feedback },
      });
      prompt += `\n\nReviewer feedback from the previous attempt:\n${feedback}`;
      continue;
    }
    if (!evidence.diff.trim()) {
      attempts.push({
        n, prompt, worker, diff: evidence.diff, checks: [], reviewer: null,
        verdict: { kind: "fail", feedback: "no changes were made" },
      });
      prompt += "\n\nReviewer feedback from the previous attempt:\nno changes were made";
      continue;
    }
    const checkResults: { command: string; result: RunResult }[] = [];
    let checkFeedback: string | null = null;
    for (const check of options.checks ?? []) {
      const result = await check.run("", options.repo, options.timeoutMs);
      checkResults.push({ command: check.name, result });
      if (result.timedOut || result.exitCode !== 0) {
        checkFeedback = [
          `check failed: ${check.name}`,
          result.timedOut ? "check timed out" : `exit code: ${String(result.exitCode)}`,
          result.stdout,
          result.stderr,
        ].filter(Boolean).join("\n");
        break;
      }
    }
    if (checkFeedback) {
      attempts.push({
        n, prompt, worker, diff: evidence.diff, checks: checkResults, reviewer: null,
        verdict: { kind: "fail", feedback: checkFeedback },
      });
      prompt += `\n\nReviewer feedback from the previous attempt:\n${checkFeedback}`;
      continue;
    }
    let currentEvidence = evidence;
    if ((options.checks?.length ?? 0) > 0) {
      currentEvidence = await options.collectEvidence(options.repo);
      if (!currentEvidence.diff.trim()) {
        const feedback = "changes disappeared after checks";
        attempts.push({
          n, prompt, worker, diff: currentEvidence.diff, checks: checkResults, reviewer: null,
          verdict: { kind: "fail", feedback },
        });
        prompt += `\n\nReviewer feedback from the previous attempt:\n${feedback}`;
        continue;
      }
    }
    const boundedDiff = reviewerDiff(currentEvidence.diff);
    const reviewer = await options.reviewer.run(
      reviewerPrompt(
        options.task,
        boundedDiff.text,
        boundedDiff.truncated,
      ),
      options.repo,
      options.timeoutMs,
    );
    let verdict = parseVerdict(reviewer.stdout);
    if (reviewer.timedOut || reviewer.exitCode !== 0) {
      const output = stripVerdictLines(reviewer.stdout);
      verdict = {
        kind: "fail",
        feedback: [
          reviewer.timedOut
            ? "reviewer timed out"
            : `reviewer exited with code ${String(reviewer.exitCode)}`,
          output,
        ].filter(Boolean).join("\n\n"),
      };
    }
    const postReviewEvidence = await options.collectEvidence(options.repo);
    if (postReviewEvidence.diff !== currentEvidence.diff
        || postReviewEvidence.state !== currentEvidence.state) {
      verdict = {
        kind: "fail",
        feedback: "reviewer changed the working tree; reviewer processes must be read-only",
      };
    }
    attempts.push({
      n, prompt, worker, diff: currentEvidence.diff, postReviewDiff: postReviewEvidence.diff,
      checks: checkResults, reviewer, verdict,
    });
    if (verdict.kind === "pass") return { kind: "passed", attempts };
    prompt += `\n\nReviewer feedback from the previous attempt:\n${verdict.feedback}`;
  }
  return { kind: "exhausted", attempts };
}
