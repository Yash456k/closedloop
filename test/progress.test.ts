import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { main } from "../src/cli.js";
import { sh } from "../src/sh.js";

const restorers: Array<() => void> = [];
afterEach(() => { for (const restore of restorers.splice(0)) restore(); });

const verdictScript = [
  "const fs=require('node:fs'),path=require('node:path')",
  "const out=/^Write step results to: (.+)$/m.exec(process.argv[1])?.[1]",
  "if(!out)process.exit(7)",
  "fs.writeFileSync(path.join(out,'verdict.json'),JSON.stringify({verdict:'pass'}))",
].join(";");

async function fixture() {
  const repo = await mkdtemp(join(tmpdir(), "closedloop-progress-repo-"));
  await sh("git", ["init", "-q"], repo, 5_000);
  await sh("git", ["config", "user.email", "test@example.invalid"], repo, 5_000);
  await sh("git", ["config", "user.name", "ClosedLoop Test"], repo, 5_000);
  await writeFile(join(repo, "base.txt"), "base\n");
  await sh("git", ["add", "base.txt"], repo, 5_000);
  await sh("git", ["commit", "-qm", "base"], repo, 5_000);
  const directory = await mkdtemp(join(tmpdir(), "closedloop-progress-config-"));
  const config = join(directory, "closedloop.json");
  await writeFile(config, JSON.stringify({
    repo, task: "write a marker", isolate: false, maxAttempts: 1, timeoutSeconds: 5,
    worker: { command: process.execPath, args: [
      "-e",
      "const fs=require('node:fs');fs.writeFileSync('changed.txt','DIFF_BODY_MARKER');process.stdout.write('AGENT_STDOUT_MARKER');process.stderr.write('AGENT_STDERR_MARKER')",
      "{{prompt}}",
    ] },
    reviewer: { command: process.execPath, args: ["-e", verdictScript, "{{prompt}}"] },
  }));
  return { repo, config };
}

function capture() {
  let stdout = "", stderr = "";
  const out = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { stdout += String(chunk); return true; });
  const err = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => { stderr += String(chunk); return true; });
  const restore = () => { out.mockRestore(); err.mockRestore(); };
  restorers.push(restore);
  return { stdout: () => stdout, stderr: () => stderr, restore };
}

async function invoke(extra: string[] = []) {
  const { repo, config } = await fixture();
  const output = capture();
  const code = await main(["--json", ...extra, config]);
  output.restore();
  restorers.pop();
  const ids = await import("node:fs/promises").then(({ readdir }) => readdir(join(repo, ".git", "closedloop", "runs")));
  const events = (await readFile(join(repo, ".git", "closedloop", "runs", ids[0]!, "events.ndjson"), "utf8"))
    .trim().split("\n").map((line) => JSON.parse(line));
  return { code, events, stdout: output.stdout(), stderr: output.stderr() };
}

describe.sequential("CLI live progress", () => {
  it("keeps --json stdout byte-identical with and without progress", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
    restorers.push(() => clock.mockRestore());
    const normal = await invoke();
    const quiet = await invoke(["--quiet"]);
    expect(normal.code).toBe(0);
    expect(quiet.code).toBe(0);
    expect(normal.stdout).toBe(quiet.stdout);
    expect(JSON.parse(normal.stdout)).toMatchObject({ outcome: "passed", attempts: 1, branch: null });
  });

  it("emits one safe progress line per event in stored order", async () => {
    const result = await invoke();
    const lines = result.stderr.trimEnd().split("\n");
    const progress = lines.slice(0, result.events.length);
    expect(progress).toHaveLength(result.events.length);
    for (const [index, event] of result.events.entries()) {
      if (event.type === "run_started") expect(progress[index]).toBe(`run ${event.runId} started · follow with: closedloop watch ${event.runId}`);
      else if (event.type === "run_finished") expect(progress[index]).toMatch(/^run finished: passed \(1 attempt, /);
      else if (event.type === "job_started") expect(progress[index]).toBe(`job ${event.job} started`);
      else if (event.type === "job_finished") expect(progress[index]).toBe(`job ${event.job} finished: ${event.outcome}`);
      else expect(progress[index]).toContain(event.type);
    }
    expect(progress.join("\n")).not.toMatch(/AGENT_STDOUT_MARKER|AGENT_STDERR_MARKER|DIFF_BODY_MARKER/);
  });

  it("suppresses progress and the watch hint under --quiet", async () => {
    const result = await invoke(["--quiet"]);
    expect(result.stderr).not.toContain("follow with: closedloop watch");
    expect(result.stderr).not.toContain("worker_started");
    expect(result.stderr).not.toContain("run finished:");
    expect(result.stderr).toContain("passed\n");
    expect(result.stderr).toContain("log:");
  });
});
