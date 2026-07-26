import { mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";

async function configFile(value: unknown): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "closedloop-test-"));
  const path = join(directory, "closedloop.json");
  await writeFile(path, JSON.stringify(value));
  return path;
}

describe("config validation", () => {
  const worker = { command: "worker", args: ["{{prompt}}"] };
  const reviewer = { command: "reviewer", args: ["{{prompt}}"] };
  it("names a missing task before commands can run", async () => {
    const path = await configFile({
      worker: { command: "worker", args: ["{{prompt}}"] },
      reviewer: { command: "reviewer", args: ["{{prompt}}"] },
    });
    await expect(loadConfig(path)).rejects.toThrow(/task/);
  });

  it("names a negative maxAttempts before commands can run", async () => {
    const path = await configFile({
      task: "task",
      worker: { command: "worker", args: ["{{prompt}}"] },
      reviewer: { command: "reviewer", args: ["{{prompt}}"] },
      maxAttempts: -1,
    });
    await expect(loadConfig(path)).rejects.toThrow(/maxAttempts/);
  });

  it("rejects a prompt placeholder embedded in a longer argument", async () => {
    const path = await configFile({
      task: "task",
      worker: { command: "worker", args: ["prefix={{prompt}}"] },
      reviewer: { command: "reviewer", args: ["{{prompt}}"] },
    });
    await expect(loadConfig(path)).rejects.toThrow(/worker.*whole array element/);
  });

  it("rejects duplicate prompt placeholders", async () => {
    const path = await configFile({
      task: "task",
      worker: { command: "worker", args: ["{{prompt}}", "{{prompt}}"] },
      reviewer: { command: "reviewer", args: ["{{prompt}}"] },
    });
    await expect(loadConfig(path)).rejects.toThrow(/worker.*whole array element/);
  });

  it("rejects blank executable and check commands", async () => {
    const blankExecutable = await configFile({
      task: "task",
      worker: { command: "  ", args: ["{{prompt}}"] },
      reviewer: { command: "reviewer", args: ["{{prompt}}"] },
    });
    await expect(loadConfig(blankExecutable)).rejects.toThrow(/worker.command.*blank/);
    const blankCheck = await configFile({
      task: "task",
      worker: { command: "worker", args: ["{{prompt}}"] },
      reviewer: { command: "reviewer", args: ["{{prompt}}"] },
      checks: [" \n "],
    });
    await expect(loadConfig(blankCheck)).rejects.toThrow(/checks.0.*blank/);
    const quotedEmptyCheck = await configFile({
      task: "task",
      worker: { command: "worker", args: ["{{prompt}}"] },
      reviewer: { command: "reviewer", args: ["{{prompt}}"] },
      checks: ["''"],
    });
    await expect(loadConfig(quotedEmptyCheck)).rejects.toThrow(/checks.0.*blank/);
  });

  it("rejects every no-decider form with the job name", async () => {
    for (const checks of [undefined, []]) {
      const path = await configFile({
        defaults: { worker }, jobs: [{ name: "unsafe", task: "task", ...(checks ? { checks } : {}) }],
      });
      await expect(loadConfig(path)).rejects.toThrow(
        "job unsafe has no decider: set reviewer or checks",
      );
    }
  });

  it("rejects zero attempts on a named job", async () => {
    const path = await configFile({
      defaults: { worker, reviewer }, jobs: [{ name: "bad", task: "task", maxAttempts: 0 }],
    });
    await expect(loadConfig(path)).rejects.toThrow(
      "invalid config: job bad maxAttempts must be at least 1",
    );
  });

  it("rejects fractional attempts with the job name", async () => {
    const path = await configFile({
      defaults: { worker, reviewer }, jobs: [{ name: "fractional", task: "task", maxAttempts: 1.5 }],
    });
    await expect(loadConfig(path)).rejects.toThrow(
      "invalid config: job fractional maxAttempts must be an integer",
    );
  });

  it("validates the merged maxAttempts and permits a valid job override", async () => {
    const path = await configFile({
      defaults: { worker, reviewer, maxAttempts: 0 },
      jobs: [{ name: "good", task: "task", maxAttempts: 1 }],
    });
    await expect(loadConfig(path)).resolves.toMatchObject({
      jobs: [expect.objectContaining({ name: "good", maxAttempts: 1 })],
    });
    const bad = await configFile({
      defaults: { worker, reviewer, maxAttempts: 0 },
      jobs: [{ name: "bad", task: "task" }],
    });
    await expect(loadConfig(bad)).rejects.toThrow(
      "invalid config: job bad maxAttempts must be at least 1",
    );
  });

  it("reads context at load and rejects missing and oversized files", async () => {
    const missing = await configFile({
      repo: ".", defaults: { worker, reviewer }, jobs: [{ name: "docs", task: "task", context: ["missing"] }],
    });
    await expect(loadConfig(missing)).rejects.toThrow(/job docs.*missing/);
    const oversized = await configFile({
      repo: ".", defaults: { worker, reviewer, contextLimitBytes: 3 },
      jobs: [{ name: "docs", task: "task", context: ["context.txt"] }],
    });
    await writeFile(join(dirname(oversized), "context.txt"), "four");
    const value = JSON.parse(await (await import("node:fs/promises")).readFile(oversized, "utf8"));
    value.repo = dirname(oversized);
    await writeFile(oversized, JSON.stringify(value));
    await expect(loadConfig(oversized)).rejects.toThrow(/job docs.*contextLimitBytes/);
  });

  it("merges every default while job values replace inherited values", async () => {
    const modernPath = await configFile({
      repo: ".",
      defaults: {
        worker, reviewer, checks: ["node -e ok"], maxAttempts: 7,
        timeoutSeconds: 9, isolate: true, verbose: true,
        context: ["default.txt"], constraints: ["default constraint"],
        contextLimitBytes: 4096,
      },
      jobs: [{
        name: "one", task: "task",
        worker: { command: "job-worker", args: ["{{prompt}}"] },
        checks: [], maxAttempts: 2, isolate: false, context: [],
        constraints: ["job constraint"],
      }],
    });
    const modernValue = JSON.parse(await (await import("node:fs/promises")).readFile(modernPath, "utf8"));
    modernValue.repo = dirname(modernPath);
    await writeFile(join(dirname(modernPath), "default.txt"), "default context");
    await writeFile(modernPath, JSON.stringify(modernValue));
    const modern = await loadConfig(modernPath);
    expect(modern.jobs[0]).toMatchObject({
      worker: { command: "job-worker" }, reviewer, checks: [], maxAttempts: 2,
      timeoutSeconds: 9, isolate: false, verbose: true, context: [],
      constraints: ["job constraint"], contextLimitBytes: 4096,
    });
    expect(modern.jobs[0]?.contextText).toContain("job constraint");
    expect(modern.jobs[0]?.contextText).not.toContain("default context");
  });

  it("wraps the flat format and rejects ambiguous job labels", async () => {
    const flatPath = await configFile({ task: "task", worker, reviewer });
    const flat = await loadConfig(flatPath);
    expect(flat.jobs[0]?.name).toBe("default");
    expect(flat.legacy).toBe(true);

    const duplicate = await configFile({
      defaults: { worker, reviewer },
      jobs: [{ name: "same", task: "one" }, { name: "same", task: "two" }],
    });
    await expect(loadConfig(duplicate)).rejects.toThrow(/job same.*duplicate/);

    const blank = await configFile({
      defaults: { worker, reviewer }, jobs: [{ name: "blank", task: "   " }],
    });
    await expect(loadConfig(blank)).rejects.toThrow(/jobs\.0\.task.*at least 1/i);
  });

  it("budgets the complete delimited block and rejects context symlink escapes", async () => {
    const path = await configFile({
      repo: ".", defaults: { worker, reviewer },
      jobs: [{ name: "bounded", task: "task", contextLimitBytes: 70, constraints: ["frame-costs-count"] }],
    });
    const value = JSON.parse(await (await import("node:fs/promises")).readFile(path, "utf8"));
    value.repo = dirname(path);
    await writeFile(path, JSON.stringify(value));
    await expect(loadConfig(path)).rejects.toThrow(
      "job bounded complete context block exceeds contextLimitBytes (70)",
    );

    const outside = join(dirname(path), "..", `outside-${Date.now()}.txt`);
    await writeFile(outside, "secret");
    await symlink(outside, join(dirname(path), "escape.txt"));
    value.jobs[0] = { name: "escape", task: "task", context: ["escape.txt"] };
    await writeFile(path, JSON.stringify(value));
    await expect(loadConfig(path)).rejects.toThrow("job escape context path escapes repo via symlink");
  });

  it("produces unmistakably delimited complete context", async () => {
    const path = await configFile({
      repo: ".", defaults: { worker, reviewer },
      jobs: [{ name: "docs", task: "task", context: ["doc.txt"], constraints: ["stay local"] }],
    });
    await writeFile(join(dirname(path), "doc.txt"), "authority");
    const value = JSON.parse(await (await import("node:fs/promises")).readFile(path, "utf8"));
    value.repo = dirname(path);
    await writeFile(path, JSON.stringify(value));
    const loaded = await loadConfig(path);
    expect(loaded.jobs[0]?.contextText).toContain("BEGIN CLOSEDLOOP INJECTED CONTEXT");
    expect(loaded.jobs[0]?.contextText).toContain("BEGIN CONTEXT FILE doc.txt");
    expect(loaded.jobs[0]?.contextText).toContain("END CONTEXT FILE doc.txt");
    expect(loaded.jobs[0]?.contextText).toContain("END CLOSEDLOOP INJECTED CONTEXT");
  });
});
