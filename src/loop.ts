import { createHash } from "node:crypto";
import type { Evidence } from "./evidence.js";
import type { RunResult, Runner } from "./runner.js";

export type Verdict = { kind: "pass" } | { kind: "fail"; feedback: string };
export interface Attempt {
  n: number; prompt: string; worker: RunResult; diff: string; postReviewDiff?: string;
  checks: { command: string; result: RunResult }[]; reviewer: RunResult | null; verdict: Verdict;
}
export type Outcome =
  | { kind: "passed"; attempts: Attempt[] }
  | { kind: "exhausted"; attempts: Attempt[] }
  | { kind: "limitCycle"; attempts: Attempt[] }
  | { kind: "aborted"; reason: string; attempts: Attempt[] };
export interface LoopEvent { type: string; attempt?: number; [key: string]: unknown }
export interface LoopOptions {
  task: string; repo: string; maxAttempts: number; timeoutMs: number; worker: Runner;
  reviewer?: Runner; checks?: Runner[]; contextText?: string; constraints?: string[];
  collectEvidence: (repo: string) => Promise<Evidence>;
  event?: (event: LoopEvent) => Promise<void>;
}
const verdictPattern = /^VERDICT:\s*(PASS|FAIL)\s*$/gm;
const maxReviewerDiffBytes = 100 * 1024;
const emit = async (options: LoopOptions, event: LoopEvent) => options.event?.(event);
const strip = (s: string) => s.replace(/^VERDICT:\s*(PASS|FAIL)\s*$(?:\r?\n)?/gm, "").trim();

export function parseVerdict(stdout: string): Verdict {
  const matches = [...stdout.matchAll(verdictPattern)];
  const finalLine = stdout.trimEnd().split(/\r?\n/).at(-1) ?? "";
  const final = /^VERDICT:\s*(PASS|FAIL)\s*$/.exec(finalLine);
  if (matches.length > 1) return {
    kind: "fail",
    feedback: ["reviewer produced multiple verdict lines", strip(stdout)].filter(Boolean).join("\n\n"),
  };
  if (!final) {
    const reason = matches.length
      ? "reviewer output continued after its verdict; the final line must be VERDICT: PASS or VERDICT: FAIL"
      : "reviewer produced no parseable verdict";
    return { kind: "fail", feedback: [reason, strip(stdout)].filter(Boolean).join("\n\n") };
  }
  return final[1] === "PASS" ? { kind: "pass" } : { kind: "fail", feedback: strip(stdout) };
}
function material(options: LoopOptions): string {
  if (options.contextText?.startsWith("BEGIN CLOSEDLOOP INJECTED CONTEXT")) return options.contextText;
  return [
    "BEGIN CLOSEDLOOP INJECTED CONTEXT",
    options.contextText ?? "",
    options.constraints?.length ? `BEGIN CONSTRAINTS\n${options.constraints.map((x) => `- ${x}`).join("\n")}\nEND CONSTRAINTS` : "",
    "END CLOSEDLOOP INJECTED CONTEXT",
  ].filter(Boolean).join("\n\n");
}
function reviewPrompt(options: LoopOptions, diff: string): string {
  return [
    "Independently review actual changes against the task and supplied context.",
    "Return FAIL if any constraint is violated. Use FAIL for uncertainty.",
    "End with exactly: VERDICT: PASS or VERDICT: FAIL",
    `Task:\n${options.task}`, material(options),
    `Diff:\n${diff}`,
  ].filter(Boolean).join("\n\n");
}
function failureFingerprint(attempt: Attempt): string {
  const failing = attempt.checks.filter((c) => c.result.timedOut || c.result.exitCode !== 0)
    .map((c) => `${c.command}:${c.result.timedOut ? "timeout" : String(c.result.exitCode)}`).sort();
  const value = failing.length ? failing.join("\n")
    : attempt.verdict.kind === "fail" ? attempt.verdict.feedback.trim().replace(/\s+/g, " ").toLowerCase() : "";
  return createHash("sha256").update(value).digest("hex");
}

/** Runs one fail-closed job, with checks-only acceptance when configured. */
export async function loop(options: LoopOptions): Promise<Outcome> {
  const attempts: Attempt[] = [];
  const repeats = new Map<string, number>();
  let prompt = [options.task, material(options)].filter(Boolean).join("\n\n");
  for (let n = 1; n <= options.maxAttempts; n += 1) {
    await emit(options, { type: "attempt_started", attempt: n });
    await emit(options, { type: "worker_started", attempt: n });
    const worker = await options.worker.run(prompt, options.repo, options.timeoutMs);
    await emit(options, { type: "worker_exited", attempt: n, result: worker });
    let evidence = await options.collectEvidence(options.repo);
    const checks: Attempt["checks"] = [];
    let verdict: Verdict | null = null;
    if (worker.timedOut || worker.exitCode !== 0) verdict = { kind: "fail", feedback: worker.timedOut
      ? "worker timed out" : worker.exitCode === null ? "worker crashed" : `worker exited with code ${worker.exitCode}` };
    else if (!evidence.diff.trim()) verdict = { kind: "fail", feedback: "no changes were made" };
    if (!verdict && (options.checks?.length ?? 0)) {
      await emit(options, { type: "checks_started", attempt: n });
      for (const check of options.checks!) {
        const result = await check.run("", options.repo, options.timeoutMs);
        checks.push({ command: check.name, result });
        await emit(options, { type: "check_result", attempt: n, command: check.name, result });
      }
      evidence = await options.collectEvidence(options.repo);
      const failed = checks.filter((c) => c.result.timedOut || c.result.exitCode !== 0);
      if (failed.length) verdict = { kind: "fail", feedback: failed.map((c) => [
        `check failed: ${c.command}`, c.result.timedOut ? "check timed out" : `exit code: ${String(c.result.exitCode)}`,
        c.result.stdout, c.result.stderr,
      ].filter(Boolean).join("\n")).join("\n\n") };
      else {
        if (!evidence.diff.trim()) verdict = { kind: "fail", feedback: "changes disappeared after checks" };
        else if (!options.reviewer) verdict = { kind: "pass" };
      }
    }
    let reviewer: RunResult | null = null;
    let postReviewDiff: string | undefined;
    if (!verdict && options.reviewer) {
      const bytes = Buffer.from(evidence.diff);
      const truncated = bytes.length > maxReviewerDiffBytes;
      if (truncated) verdict = {
        kind: "fail", feedback: `diff exceeds reviewer limit (${maxReviewerDiffBytes} bytes); refusing an incomplete review`,
      };
      else {
        await emit(options, { type: "reviewer_started", attempt: n });
        reviewer = await options.reviewer.run(reviewPrompt(options, evidence.diff), options.repo, options.timeoutMs);
        await emit(options, { type: "reviewer_exited", attempt: n, result: reviewer });
        verdict = parseVerdict(reviewer.stdout);
        if (reviewer.timedOut || reviewer.exitCode !== 0) verdict = { kind: "fail", feedback: [
          reviewer.timedOut ? "reviewer timed out" : `reviewer exited with code ${String(reviewer.exitCode)}`, strip(reviewer.stdout),
        ].filter(Boolean).join("\n\n") };
        const after = await options.collectEvidence(options.repo);
        postReviewDiff = after.diff;
        if (after.diff !== evidence.diff || after.state !== evidence.state) verdict = {
          kind: "fail", feedback: "reviewer changed the working tree; reviewer processes must be read-only",
        };
      }
    }
    verdict ??= { kind: "fail", feedback: "no objective decider produced a verdict" };
    const attempt = { n, prompt, worker, diff: evidence.diff, postReviewDiff, checks, reviewer, verdict };
    attempts.push(attempt);
    let repeat = 0;
    let fingerprint: string | undefined;
    if (verdict.kind === "fail") {
      fingerprint = failureFingerprint(attempt);
      repeat = (repeats.get(fingerprint) ?? 0) + 1;
      repeats.set(fingerprint, repeat);
    }
    await emit(options, { type: "verdict", attempt: n, verdict, repeat, ...(fingerprint ? { fingerprint } : {}) });
    await emit(options, { type: "attempt_finished", attempt: n, outcome: verdict.kind, diff: evidence.diff });
    if (verdict.kind === "pass") return { kind: "passed", attempts };
    if (repeat >= 3) return { kind: "limitCycle", attempts };
    prompt += `\n\nReviewer feedback from the previous attempt:\n${verdict.feedback}`;
  }
  return { kind: "exhausted", attempts };
}
