import { describe, expect, it } from "vitest";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXIT, outcomeExitCode } from "../src/cli.js";
import { agent, type BlockEvent } from "../src/blocks.js";
import { executeJob, type Outcome } from "../src/loop.js";
import type { RunResult, Runner } from "../src/runner.js";

const result = (stdout = "", overrides: Partial<RunResult> = {}): RunResult => ({
  exitCode: 0,
  stdout,
  stderr: "",
  timedOut: false,
  durationMs: 1,
  ...overrides,
});

const runner = (outputs: RunResult[]): Runner => {
  let index = 0;
  return {
    name: "fake",
    async run() {
      return outputs[index++] ?? outputs.at(-1) ?? result();
    },
  };
};

interface TestOptions {
  task: string; repo: string; maxAttempts: number; timeoutMs: number;
  worker: Runner; reviewer?: Runner; checks?: Runner[];
  contextText?: string; constraints?: string[];
  collectEvidence: (repo: string) => Promise<{ diff: string; state?: string }>;
  event?: (event: BlockEvent) => Promise<void>;
}

const options = (overrides: Partial<TestOptions> = {}): TestOptions => ({
  task: "make the change",
  repo: "/fake",
  maxAttempts: 3,
  timeoutMs: 100,
  worker: runner([result()]),
  reviewer: runner([result("VERDICT: PASS")]),
  collectEvidence: async () => ({ diff: "diff --git a/a b/a" }),
  ...overrides,
});

function reviewerFileRunner(inner: Runner): Runner {
  return { name: inner.name, async run(prompt, cwd, timeout) {
    const output = prompt.match(/^Write step results to: (.+)$/m)?.[1];
    const value = await inner.run(prompt, cwd, timeout);
    const verdicts = value.stdout.split("\n").map((line) => line.trim())
      .filter((line) => /^VERDICT:\s*(PASS|FAIL)$/i.test(line));
    const final = value.stdout.trim().split("\n").at(-1)?.trim();
    if (output && final && value.exitCode === 0 && !value.timedOut && verdicts.length === 1 && final === verdicts[0]) {
      const verdict = /PASS$/i.test(final) ? "pass" : "fail";
      const feedback = value.stdout.split("\n").slice(0, -1).join("\n").trim();
      await writeFile(join(output, "verdict.json"), JSON.stringify({ verdict, ...(feedback ? { feedback } : {}) }));
    }
    return value;
  } };
}

async function job(value: TestOptions): Promise<Outcome> {
  const root = await mkdtemp(join(tmpdir(), "closedloop-loop-test-"));
  const context = [
    value.contextText ? `BEGIN CLOSEDLOOP INJECTED CONTEXT\n${value.contextText}\nEND CLOSEDLOOP INJECTED CONTEXT` : "",
    value.constraints?.length ? `Constraints:\n${value.constraints.join("\n")}` : "",
  ].filter(Boolean).join("\n\n");
  const worker = agent("worker", { command: "fake", args: ["{{prompt}}"], context });
  const reviewer = value.reviewer
    ? agent("reviewer", { command: "fake", args: ["{{prompt}}"], context }) : undefined;
  const reviewerRunner = value.reviewer ? reviewerFileRunner(value.reviewer) : undefined;
  return executeJob({
    task: value.task, repo: value.repo, runId: "test", runDir: join(root, "run"),
    maxAttempts: value.maxAttempts, timeoutMs: value.timeoutMs,
    worker, reviewer,
    resolveRunner: (definition) => definition.name === "worker" ? value.worker : reviewerRunner!,
    checks: value.checks ?? [], collectEvidence: value.collectEvidence, event: value.event,
  });
}

describe("loop", () => {
  it("never passes when a successful worker changes nothing", async () => {
    let reviews = 0;
    const outcome = await job(options({
      maxAttempts: 1,
      collectEvidence: async () => ({ diff: "" }),
      reviewer: { name: "unused", async run() { reviews += 1; return result("VERDICT: PASS"); } },
    }));
    expect(outcome.kind).toBe("exhausted");
    expect(outcome.attempts[0]?.reviewer).toBeNull();
    expect(outcome.attempts[0]?.verdict).toEqual({ kind: "fail", feedback: "no changes were made" });
    expect(reviews).toBe(0);
  });

  it("passes on a reviewer PASS verdict", async () => {
    const outcome = await job(options());
    expect(outcome.kind).toBe("passed");
    expect(outcome.attempts).toHaveLength(1);
    expect(outcomeExitCode(outcome)).toBe(0);
  });

  it("assigns a distinct documented code to every terminal state", () => {
    const outcomes: Outcome[] = [
      { kind: "passed", attempts: [] },
      { kind: "exhausted", attempts: [] },
      { kind: "limitCycle", attempts: [] },
      { kind: "aborted", reason: "stopped", attempts: [] },
    ];
    expect(outcomes.map(outcomeExitCode)).toEqual([
      EXIT.passed, EXIT.exhausted, EXIT.limitCycle, EXIT.aborted,
    ]);
    expect(new Set(Object.values(EXIT)).size).toBe(5);
  });

  it("passes after exactly three attempts when review fails twice", async () => {
    const reviewer = runner([
      result("first fix\nVERDICT: FAIL"),
      result("second fix\nVERDICT: FAIL"),
      result("VERDICT: PASS"),
    ]);
    const outcome = await job(options({ reviewer }));
    expect(outcome.kind).toBe("passed");
    expect(outcome.attempts).toHaveLength(3);
  });

  it("exhausts after exactly maxAttempts when review always fails", async () => {
    const outcome = await job(options({
      maxAttempts: 2,
      reviewer: runner([result("still wrong\nVERDICT: FAIL")]),
    }));
    expect(outcome.kind).toBe("exhausted");
    expect(outcome.attempts).toHaveLength(2);
  });

  it("fails closed when reviewer writes no verdict file", async () => {
    const outcome = await job(options({
      maxAttempts: 1,
      reviewer: runner([result("looks fine")]),
    }));
    expect(outcome.kind).toBe("exhausted");
    expect(outcome.attempts[0]?.verdict).toEqual({
      kind: "fail",
      feedback: "missing verdict.json",
    });
  });

  it("fails closed when verdict.json is malformed", async () => {
    const reviewer: Runner = { name: "reviewer", async run(prompt) {
      const output = prompt.match(/^Write step results to: (.+)$/m)?.[1];
      if (!output) throw new Error("missing output contract");
      await writeFile(join(output, "verdict.json"), "not-json");
      return result("diagnostic only");
    } };
    const outcome = await job(options({ reviewer, maxAttempts: 1 }));
    expect(outcome.attempts[0]?.verdict).toEqual({ kind: "fail", feedback: "malformed verdict.json" });
  });

  it("requires verdict to be exactly lowercase pass", async () => {
    const reviewer: Runner = { name: "reviewer", async run(prompt) {
      const output = prompt.match(/^Write step results to: (.+)$/m)?.[1];
      if (!output) throw new Error("missing output contract");
      await writeFile(join(output, "verdict.json"), JSON.stringify({ verdict: "PASS" }));
      return result("diagnostic only");
    } };
    const outcome = await job(options({ reviewer, maxAttempts: 1 }));
    expect(outcome.attempts[0]?.verdict).toEqual({
      kind: "fail", feedback: "verdict.json verdict was not pass",
    });
  });

  it("appends failed review feedback to the next worker prompt", async () => {
    const prompts: string[] = [];
    const worker: Runner = {
      name: "worker",
      async run(prompt) { prompts.push(prompt); return result(); },
    };
    await job(options({
      maxAttempts: 2,
      worker,
      reviewer: runner([result("add a guard\nVERDICT: FAIL"), result("VERDICT: PASS")]),
    }));
    expect(prompts[1]).toContain("add a guard");
  });

  it("fails closed on a worker timeout", async () => {
    const outcome = await job(options({
      worker: runner([result("", { exitCode: null, timedOut: true })]),
    }));
    expect(outcome.kind).toBe("limitCycle");
    expect(outcome.attempts[0]?.worker.timedOut).toBe(true);
  });

  it("fails closed on a nonzero worker exit even when it wrote a diff", async () => {
    let reviews = 0;
    const outcome = await job(options({
      maxAttempts: 1,
      worker: runner([result("claimed success", { exitCode: 7 })]),
      reviewer: { name: "reviewer", async run() { reviews += 1; return result("VERDICT: PASS"); } },
    }));
    expect(outcome.kind).toBe("exhausted");
    expect(outcome.attempts[0]?.verdict).toMatchObject({
      kind: "fail", feedback: expect.stringContaining("worker exited with code 7"),
    });
    expect(reviews).toBe(0);
  });

  it("does not invoke the reviewer after a failing check", async () => {
    let reviews = 0;
    const outcome = await job(options({
      maxAttempts: 1,
      checks: [runner([result("check stdout", { exitCode: 1, stderr: "check stderr" })])],
      reviewer: { name: "reviewer", async run() { reviews += 1; return result("VERDICT: PASS"); } },
    }));
    expect(outcome.kind).toBe("exhausted");
    expect(reviews).toBe(0);
    expect(outcome.attempts[0]?.reviewer).toBeNull();
    expect(outcome.attempts[0]?.verdict).toMatchObject({
      kind: "fail",
      feedback: expect.stringContaining("check stdout"),
    });
    expect(outcome.attempts[0]?.verdict).toMatchObject({
      feedback: expect.stringContaining("check stderr"),
    });
  });

  it("still requires reviewer PASS after a passing check", async () => {
    const outcome = await job(options({
      maxAttempts: 1,
      checks: [runner([result("ok")])],
      reviewer: runner([result("not enough\nVERDICT: FAIL")]),
    }));
    expect(outcome.kind).toBe("exhausted");
  });

  it("does not review when checks erase the diff", async () => {
    let reviews = 0;
    let collection = 0;
    const outcome = await job(options({
      maxAttempts: 1,
      checks: [runner([result("ok")])],
      collectEvidence: async () => ({ diff: collection++ === 0 ? "worker diff" : "" }),
      reviewer: {
        name: "reviewer",
        async run() { reviews += 1; return result("VERDICT: PASS"); },
      },
    }));
    expect(outcome.kind).toBe("exhausted");
    expect(reviews).toBe(0);
    expect(outcome.attempts[0]?.verdict).toEqual({
      kind: "fail", feedback: "changes disappeared after checks",
    });
  });

  it("keeps the no-checks flow and invokes the reviewer", async () => {
    let reviews = 0;
    const outcome = await job(options({
      maxAttempts: 1,
      checks: undefined,
      reviewer: {
        name: "reviewer",
        async run() { reviews += 1; return result("VERDICT: PASS"); },
      },
    }));
    expect(outcome.kind).toBe("passed");
    expect(reviews).toBe(1);
    expect(outcome.attempts[0]?.checks).toEqual([]);
  });

  it("allows checks-only success but never an empty diff", async () => {
    const passed = await job(options({
      reviewer: undefined, checks: [runner([result("ok")])], maxAttempts: 1,
    }));
    expect(passed.kind).toBe("passed");
    const empty = await job(options({
      reviewer: undefined, checks: [runner([result("ok")])], maxAttempts: 1,
      collectEvidence: async () => ({ diff: "" }),
    }));
    expect(empty.kind).toBe("exhausted");
  });

  it("injects context and constraints into worker and reviewer prompts", async () => {
    const prompts: string[] = [];
    const capture: Runner = { name: "capture", async run(prompt) {
      prompts.push(prompt); return result(prompts.length === 2 ? "VERDICT: PASS" : "");
    } };
    const outcome = await job(options({
      worker: capture, reviewer: capture, contextText: "--- docs/spec.md ---\nauthoritative",
      constraints: ["do not touch legacy"],
    }));
    expect(outcome.kind).toBe("passed");
    expect(prompts).toHaveLength(2);
    for (const prompt of prompts) {
      expect(prompt).toContain("BEGIN CLOSEDLOOP INJECTED CONTEXT");
      expect(prompt).toContain("END CLOSEDLOOP INJECTED CONTEXT");
      expect(prompt).toContain("authoritative");
      expect(prompt).toContain("do not touch legacy");
    }
    expect(prompts[1]).toContain("Return FAIL if any constraint is violated");
  });

  it("recollects evidence after failed checks so the report reflects their mutation", async () => {
    let collection = 0;
    const outcome = await job(options({
      maxAttempts: 1,
      checks: [runner([result("failed", { exitCode: 9 })])],
      collectEvidence: async () => ({ diff: collection++ === 0 ? "worker diff" : "post-check diff" }),
    }));
    expect(outcome.kind).toBe("exhausted");
    expect(outcome.attempts[0]?.diff).toBe("post-check diff");
  });

  it("runs every check and detects the third identical failure before maxAttempts", async () => {
    let second = 0;
    const events: Array<Record<string, unknown>> = [];
    const outcome = await job(options({
      maxAttempts: 10,
      checks: [
        runner([result("", { exitCode: 1 })]),
        { name: "second", async run() { second += 1; return result(); } },
      ],
      event: async (event) => { events.push(event); },
    }));
    expect(second).toBe(3);
    expect(outcome.kind).toBe("limitCycle");
    expect(outcome.attempts).toHaveLength(3);
    expect(events.filter((event) => event.type === "verdict").at(-1)).toMatchObject({
      repeat: 3, fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
  });

  it("normalizes reviewer feedback when detecting a limit cycle", async () => {
    const outcome = await job(options({
      maxAttempts: 10,
      reviewer: runner([
        result("Fix   It\nVERDICT: FAIL"),
        result(" fix it \nVERDICT: FAIL"),
        result("FIX IT\nVERDICT: FAIL"),
      ]),
    }));
    expect(outcome.kind).toBe("limitCycle");
    expect(outcome.attempts).toHaveLength(3);
  });

  it("fails a PASS when the reviewer changes the diff", async () => {
    let collection = 0;
    const diffs = ["worker diff", "reviewer mutation"];
    const outcome = await job(options({
      maxAttempts: 1,
      collectEvidence: async () => ({ diff: diffs[collection++] ?? diffs.at(-1)! }),
    }));
    expect(outcome.kind).toBe("exhausted");
    expect(outcome.attempts[0]?.verdict).toEqual({
      kind: "fail",
      feedback: "reviewer changed the working tree; reviewer processes must be read-only",
    });
    expect(outcome.attempts[0]?.diff).toBe("worker diff");
    expect(outcome.attempts[0]?.postReviewDiff).toBe("reviewer mutation");
  });

  it("fails a PASS when the reviewer changes HEAD without changing the baseline diff", async () => {
    let collection = 0;
    const outcome = await job(options({
      maxAttempts: 1,
      collectEvidence: async () => ({
        diff: "worker diff",
        state: collection++ === 0 ? "worker-head\0 M file" : "reviewer-head\0",
      }),
    }));
    expect(outcome.kind).toBe("exhausted");
    expect(outcome.attempts[0]?.verdict).toEqual({
      kind: "fail",
      feedback: "reviewer changed the working tree; reviewer processes must be read-only",
    });
  });

  it("fails closed and preserves output when the reviewer crashes", async () => {
    const outcome = await job(options({
      maxAttempts: 1,
      reviewer: runner([result("partial analysis\nVERDICT: PASS", { exitCode: 2 })]),
    }));
    expect(outcome.kind).toBe("exhausted");
    expect(outcome.attempts[0]?.verdict).toEqual({
      kind: "fail",
      feedback: "reviewer exited with code 2",
    });
  });

  it("refuses an incomplete review while retaining the full logged diff", async () => {
    let reviews = 0;
    const fullDiff = "x".repeat(110 * 1024);
    const reviewer: Runner = {
      name: "reviewer",
      async run() { reviews += 1; return result("VERDICT: PASS"); },
    };
    const outcome = await job(options({
      reviewer, maxAttempts: 1,
      collectEvidence: async () => ({ diff: fullDiff }),
    }));
    expect(outcome.kind).toBe("exhausted");
    expect(reviews).toBe(0);
    expect(outcome.attempts[0]?.verdict).toMatchObject({
      kind: "fail", feedback: expect.stringContaining("refusing an incomplete review"),
    });
    expect(outcome.attempts[0]?.diff).toBe(fullDiff);
  });
});
