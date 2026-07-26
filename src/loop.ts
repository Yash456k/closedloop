import type { Evidence } from "./evidence.js";
import {
  agent, createRunContext, loop, run, seq,
  type AgentDef, type Block, type BlockEvent, type Condition, type RunContext,
} from "./blocks.js";
import { verdictPassed } from "./conditions.js";
import type { RunResult, Runner } from "./runner.js";

/** A measured pass or fail used in compatibility logs. */
export type Verdict = { kind: "pass" } | { kind: "fail"; feedback: string };

/** One CLI compatibility attempt assembled from block execution. */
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

/** A terminal CLI job outcome preserved from v0.1.0. */
export type Outcome =
  | { kind: "passed"; attempts: Attempt[] }
  | { kind: "exhausted"; attempts: Attempt[] }
  | { kind: "limitCycle"; attempts: Attempt[] }
  | { kind: "aborted"; reason: string; attempts: Attempt[] };

/** Inputs used by the JSON CLI adapter to build a block workflow. */
export interface JobExecutionOptions {
  task: string;
  repo: string;
  runId: string;
  runDir: string;
  maxAttempts: number;
  timeoutMs: number;
  worker: AgentDef;
  reviewer?: AgentDef;
  resolveRunner: (agent: AgentDef) => Runner;
  checks: Runner[];
  collectEvidence: (repo: string) => Promise<Evidence>;
  event?: (event: BlockEvent) => Promise<void>;
}

interface Measurement {
  diff: string;
  state?: string;
  postReviewDiff?: string;
  checks: Attempt["checks"];
}

const reviewerDiffLimit = 100 * 1024;
const pass: Condition = async () => true;

function commandFailure(name: string, result: RunResult): string | null {
  if (result.timedOut) return `${name} timed out`;
  if (result.exitCode === null) return `${name} crashed`;
  if (result.exitCode !== 0) return `${name} exited with code ${result.exitCode}`;
  return null;
}

async function emit(ctx: RunContext, event: BlockEvent): Promise<void> {
  await ctx.event?.({ ...event, ...(ctx.currentAttempt ? { attempt: ctx.currentAttempt } : {}) });
}

function stage(kind: string, name: string, perform: Block["execute"]): Block {
  return { kind, name, async execute(ctx) {
    const stepIndex = Math.max(1, ctx.stepIndex);
    await emit(ctx, { type: "block_started", kind, name, stepIndex });
    try {
      const result = await perform(ctx);
      await emit(ctx, { type: "block_finished", kind, name, stepIndex, ok: result.ok });
      return result;
    } catch (error) {
      await emit(ctx, { type: "block_finished", kind, name, stepIndex, ok: false });
      throw error;
    }
  } };
}

function reviewerPrompt(options: JobExecutionOptions, ctx: RunContext, diff: string): string {
  return [
    "Independently review the actual repository changes against the task and supplied context.",
    "Write exactly one JSON object to out/verdict.json using this schema:",
    '{ "verdict": "pass" | "fail", "feedback"?: string }',
    "Use fail for uncertainty. Return FAIL if any constraint is violated.",
    "Your stdout is diagnostic only and cannot decide completion.",
    `Task:\n${options.task}`,
    `Diff:\n${diff}`,
    `The absolute output directory is: ${ctx.currentStep?.outDir ?? "the step out directory"}`,
  ].filter(Boolean).join("\n\n");
}

/** Executes one legacy JSON-config job entirely through composable blocks. */
export async function executeJob(options: JobExecutionOptions): Promise<Outcome> {
  const measurements = new Map<number, Measurement>();
  const ctx = await createRunContext({
    task: options.task, worktree: options.repo, runId: options.runId, runDir: options.runDir,
    timeoutMs: options.timeoutMs, event: options.event, runner: options.resolveRunner,
  });
  ctx.detectLimitCycle = true;
  ctx.emitLegacyEvents = true;

  const workerCall = run(options.worker, { role: "worker" });
  let workerBlockResult: Awaited<ReturnType<typeof workerCall.execute>> = { ok: true };
  const workerStage = stage("adapter", "worker", async (runCtx) => {
    workerBlockResult = await workerCall.execute(runCtx);
    return { ok: true };
  });

  const measure = stage("measure", "evidence", async (runCtx) => {
    let evidence = await options.collectEvidence(options.repo);
    const checks: Measurement["checks"] = [];
    const measurement: Measurement = { ...evidence, checks };
    measurements.set(runCtx.currentAttempt, measurement);
    runCtx.attemptDiff = evidence.diff;
    const workerStep = [...runCtx.steps].reverse().find(
      (item) => item.attempt === runCtx.currentAttempt && item.role === "worker",
    );
    const workerFailure = workerBlockResult.feedback
      ?? (workerStep ? commandFailure("worker", workerStep.result) : "worker did not run");
    if (workerFailure) {
      return { ok: false, feedback: workerFailure };
    }
    if (!evidence.diff.trim()) {
      return { ok: false, feedback: "no changes were made" };
    }
    if (options.checks.length) {
      await emit(runCtx, { type: "checks_started" });
      for (const check of options.checks) {
        const result = await check.run("", options.repo, options.timeoutMs);
        checks.push({ command: check.name, result });
        await emit(runCtx, { type: "check_result", command: check.name, result });
      }
      evidence = await options.collectEvidence(options.repo);
      measurement.diff = evidence.diff; measurement.state = evidence.state;
      runCtx.attemptDiff = evidence.diff;
      const failed = checks.filter((item) => item.result.timedOut || item.result.exitCode !== 0);
      if (failed.length) {
        const feedback = failed.map((item) => [
          `check failed: ${item.command}`,
          item.result.timedOut ? "check timed out" : `exit code: ${String(item.result.exitCode)}`,
          item.result.stdout, item.result.stderr,
        ].filter(Boolean).join("\n")).join("\n\n");
        const failureKey = failed.map((item) =>
          `${item.command}:${item.result.timedOut ? "timeout" : String(item.result.exitCode)}`).sort().join("\n");
        return { ok: false, feedback, failureKey };
      }
      if (!evidence.diff.trim()) {
        return { ok: false, feedback: "changes disappeared after checks" };
      }
    }
    if (options.reviewer && Buffer.byteLength(evidence.diff) > reviewerDiffLimit) {
      return { ok: false, feedback: `diff exceeds reviewer limit (${reviewerDiffLimit} bytes); refusing an incomplete review` };
    }
    return { ok: true };
  });

  const children: Block[] = [workerStage, measure];
  if (options.reviewer) {
    const reviewerCall = run(options.reviewer, {
      role: "reviewer",
      prompt: (runCtx) => reviewerPrompt(options, runCtx, measurements.get(runCtx.currentAttempt)?.diff ?? ""),
    });
    children.push(reviewerCall, stage("measure", "reviewer-mutation", async (runCtx) => {
      const before = measurements.get(runCtx.currentAttempt)!;
      const after = await options.collectEvidence(options.repo);
      before.postReviewDiff = after.diff;
      if (after.diff !== before.diff || after.state !== before.state) {
        return { ok: false, feedback: "reviewer changed the working tree; reviewer processes must be read-only" };
      }
      return { ok: true };
    }));
  }

  const workflow = loop({
    body: seq(children),
    until: options.reviewer ? verdictPassed() : pass,
    max: options.maxAttempts,
  });
  const result = await workflow.execute(ctx);
  const attempts: Attempt[] = ctx.iterations.map((iteration) => {
    const worker = ctx.steps.find((item) => item.attempt === iteration.attempt && item.role === "worker");
    if (!worker) throw new Error(`missing worker step for attempt ${iteration.attempt}`);
    const reviewer = ctx.steps.find((item) => item.attempt === iteration.attempt && item.role === "reviewer");
    const measured = measurements.get(iteration.attempt) ?? { diff: "", checks: [] };
    return {
      n: iteration.attempt,
      prompt: worker.prompt,
      worker: worker.result,
      diff: measured.diff,
      ...(measured.postReviewDiff === undefined ? {} : { postReviewDiff: measured.postReviewDiff }),
      checks: measured.checks,
      reviewer: reviewer?.result ?? null,
      verdict: iteration.passed ? { kind: "pass" } : { kind: "fail", feedback: iteration.feedback ?? "condition was not satisfied" },
    };
  });
  if (result.ok) return { kind: "passed", attempts };
  if (result.terminal === "limitCycle") return { kind: "limitCycle", attempts };
  return { kind: "exhausted", attempts };
}
