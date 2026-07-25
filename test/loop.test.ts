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

  it("records a worker timeout without crashing", async () => {
    const outcome = await loop(options({
      worker: runner([result("", { exitCode: null, timedOut: true })]),
    }));
    expect(outcome.kind).toBe("passed");
    expect(outcome.attempts[0]?.worker.timedOut).toBe(true);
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
