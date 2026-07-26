import { describe, expect, it } from "vitest";
import { EXIT, outcomeExitCode } from "../src/cli.js";
import { loop, parseVerdict, type LoopOptions, type Outcome } from "../src/loop.js";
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

const options = (overrides: Partial<LoopOptions> = {}): LoopOptions => ({
  task: "make the change",
  repo: "/fake",
  maxAttempts: 3,
  timeoutMs: 100,
  worker: runner([result()]),
  reviewer: runner([result("VERDICT: PASS")]),
  collectEvidence: async () => ({ diff: "diff --git a/a b/a" }),
  ...overrides,
});

describe("loop", () => {
  it("never passes when a successful worker changes nothing", async () => {
    let reviews = 0;
    const outcome = await loop(options({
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
    const outcome = await loop(options());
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
    const outcome = await loop(options({ reviewer }));
    expect(outcome.kind).toBe("passed");
    expect(outcome.attempts).toHaveLength(3);
  });

  it("exhausts after exactly maxAttempts when review always fails", async () => {
    const outcome = await loop(options({
      maxAttempts: 2,
      reviewer: runner([result("still wrong\nVERDICT: FAIL")]),
    }));
    expect(outcome.kind).toBe("exhausted");
    expect(outcome.attempts).toHaveLength(2);
  });

  it("fails closed when reviewer output has no verdict", async () => {
    const outcome = await loop(options({
      maxAttempts: 1,
      reviewer: runner([result("looks fine")]),
    }));
    expect(outcome.kind).toBe("exhausted");
    expect(outcome.attempts[0]?.verdict).toEqual({
      kind: "fail",
      feedback: "reviewer produced no parseable verdict\n\nlooks fine",
    });
  });

  it("rejects multiple verdict lines instead of letting the last one erase ambiguity", () => {
    for (const output of [
      "VERDICT: PASS\nchanged my mind\nVERDICT: FAIL",
      "VERDICT: FAIL\nfixed\nVERDICT: PASS",
    ]) {
      const verdict = parseVerdict(output);
      expect(verdict.kind).toBe("fail");
      if (verdict.kind !== "fail") throw new Error("expected failure");
      expect(verdict.feedback).toContain("multiple verdict lines");
    }
  });

  it("rejects a verdict followed by any ambiguous trailing output", () => {
    expect(parseVerdict("VERDICT: PASS\nActually uncertain")).toMatchObject({ kind: "fail" });
    expect(parseVerdict("VERDICT: PASS\nVERDICT: MAYBE")).toMatchObject({ kind: "fail" });
  });

  it("appends failed review feedback to the next worker prompt", async () => {
    const prompts: string[] = [];
    const worker: Runner = {
      name: "worker",
      async run(prompt) { prompts.push(prompt); return result(); },
    };
    await loop(options({
      maxAttempts: 2,
      worker,
      reviewer: runner([result("add a guard\nVERDICT: FAIL"), result("VERDICT: PASS")]),
    }));
    expect(prompts[1]).toContain("add a guard");
  });

  it("fails closed on a worker timeout", async () => {
    const outcome = await loop(options({
      worker: runner([result("", { exitCode: null, timedOut: true })]),
    }));
    expect(outcome.kind).toBe("limitCycle");
    expect(outcome.attempts[0]?.worker.timedOut).toBe(true);
  });

  it("fails closed on a nonzero worker exit even when it wrote a diff", async () => {
    let reviews = 0;
    const outcome = await loop(options({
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
    const outcome = await loop(options({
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
    const outcome = await loop(options({
      maxAttempts: 1,
      checks: [runner([result("ok")])],
      reviewer: runner([result("not enough\nVERDICT: FAIL")]),
    }));
    expect(outcome.kind).toBe("exhausted");
  });

  it("does not review when checks erase the diff", async () => {
    let reviews = 0;
    let collection = 0;
    const outcome = await loop(options({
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
    const outcome = await loop(options({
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
    const passed = await loop(options({
      reviewer: undefined, checks: [runner([result("ok")])], maxAttempts: 1,
    }));
    expect(passed.kind).toBe("passed");
    const empty = await loop(options({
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
    const outcome = await loop(options({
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
    const outcome = await loop(options({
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
    const outcome = await loop(options({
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
    const outcome = await loop(options({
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
    const outcome = await loop(options({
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
    const outcome = await loop(options({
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
    const outcome = await loop(options({
      maxAttempts: 1,
      reviewer: runner([result("partial analysis\nVERDICT: PASS", { exitCode: 2 })]),
    }));
    expect(outcome.kind).toBe("exhausted");
    expect(outcome.attempts[0]?.verdict).toEqual({
      kind: "fail",
      feedback: "reviewer exited with code 2\n\npartial analysis",
    });
  });

  it("refuses an incomplete review while retaining the full logged diff", async () => {
    let reviews = 0;
    const fullDiff = "x".repeat(110 * 1024);
    const reviewer: Runner = {
      name: "reviewer",
      async run() { reviews += 1; return result("VERDICT: PASS"); },
    };
    const outcome = await loop(options({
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
