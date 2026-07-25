import { describe, expect, it } from "vitest";
import { outcomeExitCode } from "../src/cli.js";
import { loop, parseVerdict, type LoopOptions } from "../src/loop.js";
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

  it("uses the last verdict when output contains both", () => {
    expect(parseVerdict("VERDICT: PASS\nchanged my mind\nVERDICT: FAIL")).toEqual({
      kind: "fail",
      feedback: "changed my mind",
    });
    expect(parseVerdict("VERDICT: FAIL\nfixed\nVERDICT: PASS")).toEqual({ kind: "pass" });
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
    expect(outcome.kind).toBe("exhausted");
    expect(outcome.attempts[0]?.worker.timedOut).toBe(true);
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

  it("truncates only the reviewer prompt while retaining the full logged diff", async () => {
    let reviewPrompt = "";
    const fullDiff = "x".repeat(110 * 1024);
    const reviewer: Runner = {
      name: "reviewer",
      async run(prompt) { reviewPrompt = prompt; return result("VERDICT: PASS"); },
    };
    const outcome = await loop(options({
      reviewer,
      collectEvidence: async () => ({ diff: fullDiff }),
    }));
    expect(reviewPrompt).toContain("Diff (truncated to 100 KB)");
    expect(reviewPrompt.length).toBeLessThan(fullDiff.length);
    expect(outcome.attempts[0]?.diff).toBe(fullDiff);
  });
});
