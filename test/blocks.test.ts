import { mkdir, mkdtemp, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  agent, createRunContext, execute, loop, run, seq, stateView,
  type Block, type BlockEvent, type Condition,
} from "../src/blocks.js";
import { checksPass, fileExists, verdictPassed } from "../src/conditions.js";
import type { RunResult, Runner } from "../src/runner.js";

const ok = (stdout = ""): RunResult => ({
  exitCode: 0, stdout, stderr: "", timedOut: false, durationMs: 1,
});

const directories = (prompt: string) => ({
  input: prompt.match(/^Read step inputs from: (.+)$/m)?.[1] ?? "",
  output: prompt.match(/^Write step results to: (.+)$/m)?.[1] ?? "",
});

async function harness(runners: Record<string, Runner>) {
  const root = await mkdtemp(join(tmpdir(), "closedloop-blocks-"));
  const worktree = join(root, "worktree"), runDir = join(root, "run");
  await mkdir(worktree);
  const ctx = await createRunContext({
    task: "build it", worktree, runDir,
    runner: (definition) => runners[definition.name]!,
  });
  return { root, worktree, runDir, ctx };
}

const definition = (name: string) => agent(name, { command: name, args: ["{{prompt}}"] });

describe("composable blocks", () => {
  it("seq stops at the first failing block", async () => {
    const calls: string[] = [];
    const { ctx } = await harness({
      one: { name: "one", async run() { calls.push("one"); return { ...ok(), exitCode: 9 }; } },
      two: { name: "two", async run() { calls.push("two"); return ok(); } },
    });
    const result = await seq([run(definition("one")), run(definition("two"))]).execute(ctx);
    expect(result.ok).toBe(false);
    expect(calls).toEqual(["one"]);
  });

  it("loop stops when its condition passes", async () => {
    let calls = 0;
    const body: Block = { kind: "fake", name: "fake", async execute() { calls += 1; return { ok: true }; } };
    const condition: Condition = async () => calls === 2;
    const { ctx } = await harness({});
    expect((await loop({ body, until: condition, max: 5 }).execute(ctx)).ok).toBe(true);
    expect(calls).toBe(2);
  });

  it("loop stops at max and validates zero max", async () => {
    let calls = 0;
    const body: Block = { kind: "fake", name: "fake", async execute() { calls += 1; return { ok: true }; } };
    const never: Condition = async () => false;
    // @ts-expect-error max is intentionally required by the public type.
    expect(() => loop({ body, until: never })).toThrow(/max/);
    expect(() => loop({ body, until: never, max: 0 })).toThrow(/max/);
    const { ctx } = await harness({});
    const result = await loop({ body, until: never, max: 4 }).execute(ctx);
    expect(result).toMatchObject({ ok: false, terminal: "max" });
    expect(calls).toBe(4);
  });

  it("copies a step out directory into the next step input by default", async () => {
    const { ctx } = await harness({
      writer: { name: "writer", async run(prompt) {
        const paths = directories(prompt); await writeFile(join(paths.output, "design.md"), "design"); return ok();
      } },
      reader: { name: "reader", async run(prompt) {
        const paths = directories(prompt);
        expect(await readFile(join(paths.input, "design.md"), "utf8")).toBe("design");
        return ok();
      } },
    });
    expect((await seq([run(definition("writer")), run(definition("reader"))]).execute(ctx)).ok).toBe(true);
    expect((await stat(join(ctx.runDir, "steps", "1"))).mode & 0o777).toBe(0o700);
    expect((await stat(join(ctx.runDir, "steps", "1", "in"))).mode & 0o777).toBe(0o700);
    expect((await stat(join(ctx.runDir, "steps", "1", "out"))).mode & 0o777).toBe(0o700);
    expect((await stat(join(ctx.runDir, "steps", "1", "out", "design.md"))).mode & 0o777).toBe(0o600);
    expect((await stat(join(ctx.runDir, "steps", "2", "in", "design.md"))).mode & 0o777).toBe(0o600);
  });

  it("explicit inputs override default wiring", async () => {
    const { ctx, runDir } = await harness({
      writer: { name: "writer", async run(prompt) {
        const paths = directories(prompt);
        await writeFile(join(paths.output, "design.md"), "chosen");
        await writeFile(join(paths.output, "ignored.md"), "ignored");
        return ok();
      } },
      other: { name: "other", async run(prompt) {
        await writeFile(join(directories(prompt).output, "latest.md"), "latest"); return ok();
      } },
      reader: { name: "reader", async run(prompt) {
        const paths = directories(prompt);
        expect(await readFile(join(paths.input, "spec.md"), "utf8")).toBe("chosen");
        await expect(readFile(join(paths.input, "latest.md"), "utf8")).rejects.toThrow();
        return ok();
      } },
    });
    const workflow = seq([
      run(definition("writer")), run(definition("other")),
      run(definition("reader"), { inputs: { "spec.md": "steps/1/out/design.md" } }),
    ]);
    expect((await workflow.execute(ctx)).ok).toBe(true);
    expect(await readFile(join(runDir, "steps", "3", "in", "spec.md"), "utf8")).toBe("chosen");
  });

  it("rejects explicit inputs outside prior protected step outputs", async () => {
    const { ctx, runDir } = await harness({ reader: { name: "reader", async run() { return ok(); } } });
    await writeFile(join(runDir, "metadata.txt"), "private");
    await expect(run(definition("reader"), { inputs: { "leak.txt": "metadata.txt" } }).execute(ctx))
      .rejects.toThrow(/prior step output/);
  });

  it("does not let fileExists follow a worktree symlink outside the repository", async () => {
    const { worktree, ctx } = await harness({});
    const outside = join(await mkdtemp(join(tmpdir(), "closedloop-outside-")), "proof.txt");
    await writeFile(outside, "external");
    await symlink(outside, join(worktree, "proof"));
    expect(await fileExists("proof")(stateView(ctx))).toBe(false);
  });

  it("turns unsupported agent artifacts into a failed block", async () => {
    const { ctx } = await harness({ writer: { name: "writer", async run(prompt) {
      await symlink("/etc/passwd", join(directories(prompt).output, "escape")); return ok();
    } } });
    await expect(run(definition("writer")).execute(ctx)).resolves.toMatchObject({ ok: false });
    await expect(readFile(join(ctx.runDir, "steps", "1", "out", "escape"))).rejects.toThrow();
  });

  it("grants Codex access to dynamic step containers", async () => {
    let invoked: { args: readonly string[] } | undefined;
    const { ctx } = await harness({});
    ctx.resolveRunner = (definition) => {
      invoked = definition;
      return { name: "codex", async run() { return ok(); } };
    };
    const codex = agent("reviewer", { command: "codex", args: ["exec", "{{prompt}}"] });
    expect((await run(codex).execute(ctx)).ok).toBe(true);
    expect(invoked?.args).toContain("workspace-write");
    expect(invoked?.args.filter((value) => value === "--add-dir")).toHaveLength(1);
  });

  it("lets a condition decide from a file written by a fake agent", async () => {
    const root = await mkdtemp(join(tmpdir(), "closedloop-condition-"));
    const worktree = join(root, "worktree"), runDir = join(root, "run");
    await mkdir(worktree);
    const workflow = loop({ body: run(definition("writer")), until: fileExists("measured.txt"), max: 2 });
    const result = await execute(workflow, {
      task: "write", worktree, runDir,
      runner: () => ({ name: "writer", async run() { await writeFile(join(worktree, "measured.txt"), "yes"); return ok(); } }),
    });
    expect(result.ok).toBe(true);
  });

  it("lets checksPass decide from direct command results", async () => {
    const { ctx } = await harness({});
    const body: Block = { kind: "fake", name: "fake", async execute() { return { ok: true }; } };
    const condition = checksPass([{ command: process.execPath, args: ["-e", "process.exit(0)"] }]);
    expect((await loop({ body, until: condition, max: 1 }).execute(ctx)).ok).toBe(true);
  });

  it("never lets stdout PASS override a failing verdict file", async () => {
    let calls = 0;
    const { ctx } = await harness({
      reviewer: { name: "reviewer", async run(prompt) {
        calls += 1;
        await writeFile(join(directories(prompt).output, "verdict.json"), JSON.stringify({ verdict: "fail", feedback: "not done" }));
        return ok("VERDICT: PASS");
      } },
    });
    const result = await loop({ body: run(definition("reviewer")), until: verdictPassed(), max: 2 }).execute(ctx);
    expect(result).toMatchObject({ ok: false, terminal: "max" });
    expect(calls).toBe(2);
    expect(ctx.feedback).toEqual(["not done", "not done"]);
  });

  it("fails closed for missing and malformed verdict files", async () => {
    for (const body of [null, "not-json"]) {
      const { ctx } = await harness({ reviewer: { name: "reviewer", async run(prompt) {
        if (body !== null) await writeFile(join(directories(prompt).output, "verdict.json"), body);
        return ok("VERDICT: PASS");
      } } });
      expect((await loop({ body: run(definition("reviewer")), until: verdictPassed(), max: 1 }).execute(ctx)).ok).toBe(false);
    }
  });

  it("supports loop containing seq containing loop", async () => {
    let innerCalls = 0, outerChecks = 0;
    const unit: Block = { kind: "unit", name: "unit", async execute() { innerCalls += 1; return { ok: true }; } };
    const innerCondition: Condition = async () => innerCalls % 2 === 0;
    const outerCondition: Condition = async () => ++outerChecks === 2;
    const workflow = loop({ body: seq([loop({ body: unit, until: innerCondition, max: 2 })]), until: outerCondition, max: 2 });
    const { ctx } = await harness({});
    expect((await workflow.execute(ctx)).ok).toBe(true);
    expect(innerCalls).toBe(4);
  });

  it("emits correctly nested block start and finish events", async () => {
    const events: BlockEvent[] = [];
    const { ctx } = await harness({ fake: { name: "fake", async run() { return ok(); } } });
    ctx.event = async (event) => { events.push(event); };
    const always: Condition = async () => true;
    await loop({ body: seq([run(definition("fake"))]), until: always, max: 1 }).execute(ctx);
    expect(events.map((event) => `${event.type}:${event.kind}`)).toEqual([
      "block_started:loop", "block_started:seq", "block_started:run",
      "block_finished:run", "block_finished:seq", "block_finished:loop",
    ]);
    expect(events.every((event) => Number.isInteger(event.stepIndex))).toBe(true);
  });

  it("keeps agent stdout out of the condition type", () => {
    const condition: Condition = async (view) => {
      // @ts-expect-error StateView intentionally has no agent stdout.
      void view.stdout;
      return false;
    };
    expect(condition).toBeTypeOf("function");
  });
});
