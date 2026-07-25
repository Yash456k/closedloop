import { spawn } from "node:child_process";
import { access, mkdtemp, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { main } from "../src/cli.js";
import { sh } from "../src/sh.js";

const spies: Array<{ mockRestore(): void }> = [];

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
});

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
        `require("node:fs").writeSync(1, ${JSON.stringify(`VERDICT: ${verdict}\n`)})`,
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
  it("removes a failed worktree and branch", async () => {
    const repo = await repository();
    const path = await config(repo, "FAIL");
    const output = capture();
    expect(await main([path])).toBe(1);
    const worktrees = await sh("git", ["worktree", "list", "--porcelain"], repo, 5_000);
    const branches = await sh("git", ["branch", "--list", "closedloop/*"], repo, 5_000);
    expect(worktrees.stdout.match(/^worktree /gm)).toHaveLength(1);
    expect(branches.stdout.trim()).toBe("");
    expect(output.stdout()).toBe("");
  });

  it("leaves every original checkout byte unchanged after isolated failure", async () => {
    const repo = await repository();
    const path = await config(repo, "FAIL");
    const before = await checkoutBytes(repo);
    capture();
    expect(await main([path])).toBe(1);
    expect(await checkoutBytes(repo)).toEqual(before);
  });

  it("keeps a failed isolated worktree with --keep", async () => {
    const repo = await repository();
    const path = await config(repo, "FAIL");
    capture();
    expect(await main(["--keep", path])).toBe(1);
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
    expect(await main([path])).toBe(1);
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
  });

  it("fails closed and removes a passing worktree when durable logging crashes", async () => {
    const repo = await repository();
    const path = await config(repo, "PASS");
    await writeFile(join(repo, ".git", "closedloop"), "blocks the log directory\n");
    const output = capture();
    expect(await main(["--json", path])).toBe(1);
    expect(JSON.parse(output.stdout())).toMatchObject({ outcome: "aborted", attempts: 1 });
    expect(output.stdout().trim().split("\n")).toHaveLength(1);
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
    expect(code).toBe(130);
    const worktrees = await sh("git", ["worktree", "list", "--porcelain"], repo, 5_000);
    expect(worktrees.stdout.match(/^worktree /gm), childStderr).toHaveLength(1);
    const branches = await sh("git", ["branch", "--list", "closedloop/*"], repo, 5_000);
    expect(branches.stdout.trim()).toBe("");
  });
});
