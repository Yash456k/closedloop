import { spawn } from "node:child_process";
import { access, chmod, mkdir, mkdtemp, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { main } from "../src/cli.js";
import { sh } from "../src/sh.js";

const spies: Array<{ mockRestore(): void }> = [];

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
});

const verdictScript = (verdict: "PASS" | "FAIL") => [
  "const fs=require('node:fs'),path=require('node:path')",
  "const out=/^Write step results to: (.+)$/m.exec(process.argv[1])?.[1]",
  "if(!out)process.exit(7)",
  `fs.writeFileSync(path.join(out,'verdict.json'),JSON.stringify({verdict:'${verdict.toLowerCase()}'}))`,
].join(";");

async function repository(): Promise<string> {
  const repo = await mkdtemp(join(tmpdir(), "closedloop-cli-"));
  await sh("git", ["init", "-q"], repo, 5_000);
  await sh("git", ["config", "user.email", "test@example.invalid"], repo, 5_000);
  await sh("git", ["config", "user.name", "ClosedLoop Test"], repo, 5_000);
  await writeFile(join(repo, "base.txt"), "base\n");
  await sh("git", ["add", "base.txt"], repo, 5_000);
  await sh("git", ["commit", "-qm", "base"], repo, 5_000);
  return repo;
}

async function config(repo: string, verdict: "PASS" | "FAIL"): Promise<string> {
  const path = join(repo, "config.json");
  const value = {
    task: "change a file",
    repo,
    maxAttempts: 1,
    timeoutSeconds: 5,
    worker: {
      command: process.execPath,
      args: ["-e", "require('node:fs').writeFileSync('changed.txt', process.argv[1])", "{{prompt}}"],
    },
    reviewer: {
      command: process.execPath,
      args: [
        "-e",
        verdictScript(verdict),
        "{{prompt}}",
      ],
    },
  };
  await writeFile(path, JSON.stringify(value));
  return path;
}

async function checkoutBytes(directory: string, relative = ""): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  for (const entry of await readdir(join(directory, relative), { withFileTypes: true })) {
    if (!relative && entry.name === ".git") continue;
    const path = join(relative, entry.name);
    if (entry.isDirectory()) Object.assign(result, await checkoutBytes(directory, path));
    else result[path] = (await readFile(join(directory, path))).toString("base64");
  }
  return result;
}

function capture() {
  let stdout = "";
  let stderr = "";
  spies.push(vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    stdout += String(chunk); return true;
  }));
  spies.push(vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr += String(chunk); return true;
  }));
  return { stdout: () => stdout, stderr: () => stderr };
}

describe("CLI isolation", () => {
  it("requires job-specific evidence and does not accept job 1's diff for job 2", async () => {
    const repo = await repository();
    const path = join(repo, "jobs.json");
    await writeFile(path, JSON.stringify({
      repo,
      defaults: {
        maxAttempts: 1, timeoutSeconds: 5,
        worker: { command: process.execPath, args: [
          "-e",
          "if (process.argv[1].includes('first job')) require('node:fs').writeFileSync('first.txt', 'one')",
          "{{prompt}}",
        ] },
        reviewer: { command: process.execPath, args: [
          "-e", verdictScript("PASS"), "{{prompt}}",
        ] },
      },
      jobs: [{ name: "one", task: "first job" }, { name: "two", task: "second job" }],
    }));
    const output = capture();
    expect(await main([path])).toBe(2);
    const log = output.stderr().match(/^log: (.+)$/m)?.[1];
    const stored = JSON.parse(await readFile(log!, "utf8"));
    expect(stored.attempts, JSON.stringify(stored, null, 2)).toHaveLength(2);
    expect(stored.attempts[0].verdict.kind).toBe("pass");
    expect(stored.attempts[1].verdict).toEqual({ kind: "fail", feedback: "no changes were made" });
    expect(stored.attempts[1].diff).toBe("");
  });

  it("does not start job 2 after job 1 fails", async () => {
    const repo = await repository();
    const marker = join(repo, "second-started");
    const path = join(repo, "stop.json");
    await writeFile(path, JSON.stringify({
      repo,
      defaults: {
        maxAttempts: 1,
        worker: { command: process.execPath, args: [
          "-e",
          "if (process.argv[1].includes('second')) require('node:fs').writeFileSync(process.argv[2], 'bad')",
          "{{prompt}}", marker,
        ] },
        reviewer: { command: process.execPath, args: [
          "-e", verdictScript("PASS"), "{{prompt}}",
        ] },
      },
      jobs: [{ name: "one", task: "first" }, { name: "two", task: "second" }],
    }));
    capture();
    expect(await main([path])).toBe(2);
    await expect(access(marker)).rejects.toThrow();
    const ids = await readdir(join(repo, ".git", "closedloop", "runs"));
    const events = (await readFile(join(repo, ".git", "closedloop", "runs", ids[0]!, "events.ndjson"), "utf8"))
      .trim().split("\n").map((line) => JSON.parse(line));
    expect(events.some((event) => event.job === "two")).toBe(false);
  });

  it("honors mixed per-job isolation in both orders while carrying content forward", async () => {
    for (const isolatedFirst of [false, true]) {
      const repo = await repository();
      const directory = await mkdtemp(join(tmpdir(), "closedloop-mixed-config-"));
      const path = join(directory, "jobs.json");
      await writeFile(path, JSON.stringify({
        repo,
        defaults: {
          maxAttempts: 1, timeoutSeconds: 5,
          worker: { command: process.execPath, args: [
            "-e",
            "const fs=require('node:fs'); const name=process.argv[1].includes('first')?'first':'second'; fs.writeFileSync(name+'.txt', process.cwd())",
            "{{prompt}}",
          ] },
          reviewer: { command: process.execPath, args: [
            "-e", verdictScript("PASS"), "{{prompt}}",
          ] },
        },
        jobs: [
          { name: "first", task: "first", isolate: isolatedFirst },
          { name: "second", task: "second", isolate: !isolatedFirst },
        ],
      }));
      const output = capture();
      expect(await main(["--keep", path]), output.stderr()).toBe(0);
      const worktrees = await sh("git", ["worktree", "list", "--porcelain"], repo, 5_000);
      const paths = [...worktrees.stdout.matchAll(/^worktree (.+)$/gm)].map((match) => match[1]!);
      expect(paths).toHaveLength(2);
      const isolated = paths.find((candidate) => candidate !== repo)!;
      expect(await readFile(join(isolated, "first.txt"), "utf8")).toBeTruthy();
      expect(await readFile(join(isolated, "second.txt"), "utf8")).toBeTruthy();
      if (isolatedFirst) {
        expect(await readFile(join(repo, "first.txt"), "utf8")).toBe(isolated);
        expect(await readFile(join(repo, "second.txt"), "utf8")).toBe(repo);
      } else {
        expect(await readFile(join(repo, "first.txt"), "utf8")).toBe(repo);
        await expect(access(join(repo, "second.txt"))).rejects.toThrow();
      }
    }
  });

  it("refuses to overwrite a workspace changed externally during an isolation switch", async () => {
    const repo = await repository();
    const directory = await mkdtemp(join(tmpdir(), "closedloop-mixed-config-"));
    const path = join(directory, "jobs.json");
    const intruder = join(repo, "external.txt");
    await writeFile(path, JSON.stringify({
      repo,
      defaults: {
        maxAttempts: 1, timeoutSeconds: 5,
        worker: { command: process.execPath, args: [
          "-e",
          "const fs=require('node:fs'); fs.writeFileSync('first.txt','one'); if(process.argv[1].includes('first')) fs.writeFileSync(process.argv[2],'do not erase')",
          "{{prompt}}", intruder,
        ] },
        reviewer: { command: process.execPath, args: [
          "-e", verdictScript("PASS"), "{{prompt}}",
        ] },
      },
      jobs: [
        { name: "first", task: "first", isolate: true },
        { name: "second", task: "second", isolate: false },
      ],
    }));
    const output = capture();
    expect(await main([path]), output.stderr()).toBe(4);
    expect(await readFile(intruder, "utf8")).toBe("do not erase");
    expect(output.stderr()).toContain("target workspace changed while inactive");
  });

  it("keeps verbose bodies and job-relative diffs scoped to their own job events", async () => {
    const repo = await repository();
    const path = join(repo, "verbose.json");
    await writeFile(path, JSON.stringify({
      repo,
      defaults: {
        maxAttempts: 1,
        worker: { command: process.execPath, args: [
          "-e",
          "const fs=require('node:fs'); const two=process.argv[1].includes('job two'); fs.writeFileSync(two?'two.txt':'one.txt', two?'two'.repeat(800):'one'); fs.writeSync(1, (two?'TWO':'ONE').repeat(800))",
          "{{prompt}}",
        ] },
        reviewer: { command: process.execPath, args: [
          "-e", verdictScript("PASS"), "{{prompt}}",
        ] },
      },
      jobs: [
        { name: "one", task: "job one", verbose: true },
        { name: "two", task: "job two", verbose: false },
      ],
    }));
    const output = capture();
    expect(await main(["--keep", path]), output.stderr()).toBe(0);
    const ids = await readdir(join(repo, ".git", "closedloop", "runs"));
    const lines = (await readFile(join(repo, ".git", "closedloop", "runs", ids[0]!, "events.ndjson"), "utf8"))
      .trim().split("\n").map((line) => JSON.parse(line));
    const oneWorker = lines.find((e) => e.job === "one" && e.type === "worker_exited");
    const twoWorker = lines.find((e) => e.job === "two" && e.type === "worker_exited");
    expect(oneWorker.stdout.body).toContain("ONEONE");
    expect(twoWorker.stdout.body).toBeUndefined();
    expect(twoWorker.stdout).toMatchObject({ truncated: true, bytes: 2400 });
    expect(JSON.stringify(lines.filter((e) => e.job === "two"))).not.toContain('"body"');
    const twoFinish = lines.find((e) => e.job === "two" && e.type === "attempt_finished");
    expect(twoFinish.diff.head).toContain("two.txt");
    expect(twoFinish.diff.head).not.toContain("one.txt");
  });

  it("runs a v0.0.2 flat config end-to-end as job default", async () => {
    const repo = await repository();
    const path = await config(repo, "PASS");
    capture();
    expect(await main(["--keep", path])).toBe(0);
    const ids = await readdir(join(repo, ".git", "closedloop", "runs"));
    const events = (await readFile(join(repo, ".git", "closedloop", "runs", ids[0]!, "events.ndjson"), "utf8"))
      .trim().split("\n").map((line) => JSON.parse(line));
    expect(events.find((e) => e.type === "job_started")?.job).toBe("default");
  });

  it("uses the distinct config error exit code", async () => {
    const repo = await repository();
    const path = join(repo, "invalid.json");
    await writeFile(path, "{}");
    capture();
    expect(await main([path])).toBe(5);
  });

  it("status reports a dead-PID run as crashed without blocking", async () => {
    const repo = await repository();
    const runId = "dead-run";
    const runDir = join(repo, ".git", "closedloop", "runs", runId);
    await mkdir(runDir, { recursive: true });
    await writeFile(join(runDir, "events.ndjson"), `${JSON.stringify({
      ts: new Date(0).toISOString(), type: "run_started", runId, pid: 2_147_483_647,
    })}\n`);
    const previous = process.cwd();
    const output = capture();
    try {
      process.chdir(repo);
      const started = Date.now();
      expect(await main(["status", "--json"])).toBe(0);
      expect(Date.now() - started).toBeLessThan(2_000);
    } finally { process.chdir(previous); }
    expect(JSON.parse(output.stdout())).toMatchObject({ id: runId, state: "crashed" });
  });

  it("watch forwards exact NDJSON but returns aborted for a crashed run", async () => {
    const repo = await repository();
    const runId = "dead-watch";
    const runDir = join(repo, ".git", "closedloop", "runs", runId);
    await mkdir(runDir, { recursive: true });
    const exact = `{ "ts":"${new Date(0).toISOString()}", "type":"run_started", "runId":"${runId}", "pid":2147483647 }`;
    await writeFile(join(runDir, "events.ndjson"), `${exact}\n`);
    const previous = process.cwd();
    const output = capture();
    try {
      process.chdir(repo);
      expect(await main(["watch", runId, "--json"])).toBe(4);
    } finally { process.chdir(previous); }
    expect(output.stdout()).toBe(`${exact}\n`);
  });

  it("flushes events while a slow worker runs and brackets a completed run", async () => {
    const repo = await repository();
    const marker = join(repo, "worker-started");
    const path = join(repo, "live.json");
    await writeFile(path, JSON.stringify({
      task: "slow change", repo, isolate: true, maxAttempts: 1,
      worker: { command: process.execPath, args: [
        "-e",
        "require('node:fs').writeFileSync(process.argv[1], 'yes'); setTimeout(() => require('node:fs').writeFileSync('changed.txt', 'done'), 350)",
        marker, "{{prompt}}",
      ] },
      reviewer: { command: process.execPath, args: [
        "-e", verdictScript("PASS"), "{{prompt}}",
      ] },
    }));
    capture();
    const running = main(["--keep", path]);
    for (let n = 0; n < 100; n += 1) {
      try { await access(marker); break; } catch { await new Promise((done) => setTimeout(done, 10)); }
    }
    const runRoot = join(repo, ".git", "closedloop", "runs");
    let eventPath = "";
    for (let n = 0; n < 100; n += 1) {
      const ids = await readdir(runRoot).catch(() => []);
      if (ids[0]) { eventPath = join(runRoot, ids[0], "events.ndjson"); break; }
      await new Promise((done) => setTimeout(done, 10));
    }
    const partial = (await readFile(eventPath, "utf8")).trim().split("\n").map((x) => JSON.parse(x));
    expect(partial.some((e) => e.type === "worker_started")).toBe(true);
    expect(partial.some((e) => e.type === "worker_exited")).toBe(false);
    expect(await running).toBe(0);
    const complete = (await readFile(eventPath, "utf8")).trim().split("\n").map((x) => JSON.parse(x));
    expect(complete[0].type).toBe("run_started");
    expect(complete.at(-1).type).toBe("run_finished");
    const stack: string[] = [];
    for (const event of complete.filter((value) => value.type === "block_started" || value.type === "block_finished")) {
      const key = `${event.kind}:${event.name}:${event.stepIndex}`;
      if (event.type === "block_started") stack.push(key);
      else expect(stack.pop()).toBe(key);
    }
    expect(stack).toEqual([]);
    expect(complete.some((event) => event.type === "block_started" && event.kind === "loop")).toBe(true);
  });

  it("removes a failed worktree and branch", async () => {
    const repo = await repository();
    const path = await config(repo, "FAIL");
    const output = capture();
    expect(await main([path])).toBe(2);
    const worktrees = await sh("git", ["worktree", "list", "--porcelain"], repo, 5_000);
    const branches = await sh("git", ["branch", "--list", "closedloop/*"], repo, 5_000);
    expect(worktrees.stdout.match(/^worktree /gm)).toHaveLength(1);
    expect(branches.stdout.trim()).toBe("");
    expect(output.stdout()).toBe("");
  });

  it("treats unsupported step artifacts as failure rather than abort", async () => {
    const repo = await repository();
    const path = await config(repo, "PASS");
    const value = JSON.parse(await readFile(path, "utf8"));
    value.maxAttempts = 1;
    value.worker.args = ["-e", [
      "const fs=require('node:fs'),p=require('node:path'),q=process.argv[1]",
      "const o=/^Write step results to: (.+)$/m.exec(q)?.[1]",
      "fs.writeFileSync('changed.txt','done');fs.symlinkSync('/etc/passwd',p.join(o,'escape'))",
    ].join(";"), "{{prompt}}"];
    await writeFile(path, JSON.stringify(value));
    capture();
    expect(await main([path])).toBe(2);
  });

  it("leaves every original checkout byte unchanged after isolated failure", async () => {
    const repo = await repository();
    const path = await config(repo, "FAIL");
    const before = await checkoutBytes(repo);
    capture();
    expect(await main([path])).toBe(2);
    expect(await checkoutBytes(repo)).toEqual(before);
  });

  it("keeps a failed isolated worktree with --keep", async () => {
    const repo = await repository();
    const path = await config(repo, "FAIL");
    capture();
    expect(await main(["--keep", path])).toBe(2);
    const worktrees = await sh("git", ["worktree", "list", "--porcelain"], repo, 5_000);
    expect(worktrees.stdout).toContain("closedloop-");
  });

  it("preserves a failed branch when the worker committed", async () => {
    const repo = await repository();
    const path = await config(repo, "FAIL");
    const value = JSON.parse(await readFile(path, "utf8")) as {
      worker: { command: string; args: string[] };
    };
    value.worker.command = "git";
    value.worker.args = ["commit", "--allow-empty", "-qm", "{{prompt}}"];
    await writeFile(path, JSON.stringify(value));
    const output = capture();
    expect(await main([path])).toBe(2);
    const worktrees = await sh("git", ["worktree", "list", "--porcelain"], repo, 5_000);
    expect(worktrees.stdout.match(/^worktree /gm)).toHaveLength(1);
    const branches = await sh("git", ["branch", "--list", "closedloop/*"], repo, 5_000);
    expect(branches.stdout.trim()).toMatch(/closedloop\//);
    expect(output.stderr()).toContain("retained because its tip moved");
  });

  it("emits only one parseable JSON object on stdout", async () => {
    const repo = await repository();
    const path = await config(repo, "PASS");
    const output = capture();
    const code = await main(["--json", path]);
    expect(code, `${output.stderr()}\n${output.stdout()}`).toBe(0);
    const parsed = JSON.parse(output.stdout());
    expect(parsed).toMatchObject({ outcome: "passed", attempts: 1 });
    expect(parsed.branch).toMatch(/^closedloop\//);
    expect(output.stdout().trim().split("\n")).toHaveLength(1);
    expect(output.stderr()).toContain("log:");
    expect(output.stderr()).toContain(`git merge ${parsed.branch as string}`);
    expect(output.stderr()).toContain("Passing changes kept in");
    const logPath = output.stderr().match(/^log: (.+)$/m)?.[1];
    expect(logPath).toBeTruthy();
    expect((await stat(logPath!)).mode & 0o777).toBe(0o600);
    expect((await stat(dirname(logPath!))).mode & 0o777).toBe(0o700);
    const storage = join(repo, ".git", "closedloop");
    const runRoot = join(storage, "runs");
    const runId = (await readdir(runRoot))[0]!;
    expect((await stat(storage)).mode & 0o777).toBe(0o700);
    expect((await stat(runRoot)).mode & 0o777).toBe(0o700);
    expect((await stat(join(runRoot, runId))).mode & 0o777).toBe(0o700);
    expect((await stat(join(runRoot, runId, "events.ndjson"))).mode & 0o777).toBe(0o600);
  });

  it("fails closed and removes a passing worktree when durable logging crashes", async () => {
    const repo = await repository();
    const path = await config(repo, "PASS");
    const storage = join(repo, ".git", "closedloop");
    await mkdir(join(storage, "runs"), { recursive: true });
    await chmod(storage, 0o700); await chmod(join(storage, "runs"), 0o700);
    await writeFile(join(storage, "logs"), "blocks the log directory\n");
    const output = capture();
    expect(await main(["--json", "--keep", path])).toBe(4);
    expect(JSON.parse(output.stdout())).toMatchObject({ outcome: "aborted", attempts: 1 });
    expect(output.stdout().trim().split("\n")).toHaveLength(1);
    const ids = await readdir(join(storage, "runs"));
    const events = (await readFile(join(storage, "runs", ids[0]!, "events.ndjson"), "utf8"))
      .trim().split("\n").map((line) => JSON.parse(line));
    expect(events.filter((event) => event.type === "worker_exited")).toHaveLength(1);
    expect(events.filter((event) => event.type === "reviewer_exited")).toHaveLength(1);
    const worktrees = await sh("git", ["worktree", "list", "--porcelain"], repo, 5_000);
    expect(worktrees.stdout.match(/^worktree /gm)).toHaveLength(1);
    const branches = await sh("git", ["branch", "--list", "closedloop/*"], repo, 5_000);
    expect(branches.stdout.trim()).toBe("");
  });

  it.skipIf(process.platform === "win32")("cleans an isolated worktree on SIGINT", async () => {
    const repo = await repository();
    const marker = join(await mkdtemp(join(tmpdir(), "closedloop-signal-")), "started");
    const path = join(repo, "signal.json");
    await writeFile(path, JSON.stringify({
      task: "wait",
      repo,
      maxAttempts: 1,
      timeoutSeconds: 30,
      worker: {
        command: process.execPath,
        args: [
          "-e",
          "require('node:fs').writeFileSync(process.argv[1], 'yes'); setInterval(() => {}, 1000)",
          marker,
          "{{prompt}}",
        ],
      },
      reviewer: {
        command: process.execPath,
        args: ["-e", "process.exit(1)", "{{prompt}}"],
      },
    }));
    const child = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", "--keep", path], {
      cwd: process.cwd(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let childStderr = "";
    child.stderr.on("data", (chunk: Buffer) => { childStderr += chunk.toString(); });
    let workerStarted = false;
    for (let n = 0; n < 100; n += 1) {
      try { await access(marker); workerStarted = true; break; } catch { /* keep polling */ }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(workerStarted).toBe(true);
    child.kill("SIGINT");
    const code = await new Promise<number | null>((resolve) => child.once("close", resolve));
    expect(code).toBe(4);
    const abortedLog = childStderr.match(/^log: (.+)$/m)?.[1];
    expect(abortedLog, childStderr).toBeTruthy();
    expect(JSON.parse(await readFile(abortedLog!, "utf8"))).toMatchObject({
      kind: "aborted", reason: "aborted by signal",
    });
    expect((await stat(abortedLog!)).mode & 0o777).toBe(0o600);
    const worktrees = await sh("git", ["worktree", "list", "--porcelain"], repo, 5_000);
    expect(worktrees.stdout.match(/^worktree /gm), childStderr).toHaveLength(1);
    const branches = await sh("git", ["branch", "--list", "closedloop/*"], repo, 5_000);
    expect(branches.stdout.trim()).toBe("");
  });
});
