#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.js";
import { collectEvidence } from "./evidence.js";
import { loop, type Outcome } from "./loop.js";
import { checkRunner, commandRunner, type Runner } from "./runner.js";
import { sh, terminateChildren } from "./sh.js";

interface JsonReport {
  outcome: "passed" | "exhausted" | "aborted";
  attempts: number;
  branch: string | null;
  timings: { totalMs: number; attemptsMs: number[] };
}

function help(stream: NodeJS.WritableStream = process.stdout): void {
  stream.write("Usage: closedloop [--json] [--keep] [config-path]\n\nDefaults to ./closedloop.json.\n");
}

async function git(repo: string, args: string[]) {
  return sh("git", args, repo, 30_000);
}

async function repositoryError(repo: string, requireClean: boolean): Promise<string | null> {
  const inside = await git(repo, ["rev-parse", "--is-inside-work-tree"]);
  if (inside.exitCode !== 0 || inside.stdout.trim() !== "true") {
    return "repo is not inside a git repository";
  }
  if (!requireClean) return null;
  const status = await git(repo, ["status", "--porcelain"]);
  if (status.exitCode !== 0) return "could not read git working tree status";
  return status.stdout.trim() ? "git working tree is dirty; commit or stash changes first" : null;
}

async function commonGitDir(repo: string): Promise<string> {
  const result = await git(repo, ["rev-parse", "--git-common-dir"]);
  if (result.exitCode !== 0 || !result.stdout.trim()) throw new Error("could not locate git metadata");
  const value = result.stdout.trim();
  return isAbsolute(value) ? value : resolve(repo, value);
}

async function writeLog(gitDir: string, outcome: Outcome): Promise<string> {
  const directory = join(gitDir, "closedloop", "logs");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  const timestamp = new Date().toISOString().replaceAll(":", "-");
  const path = join(directory, `run-${timestamp}-${randomUUID().slice(0, 8)}.json`);
  await writeFile(path, `${JSON.stringify(outcome, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  return path;
}

function jsonReport(outcome: Outcome, branch: string | null, started: number): JsonReport {
  return {
    outcome: outcome.kind,
    attempts: outcome.attempts.length,
    branch,
    timings: {
      totalMs: Date.now() - started,
      attemptsMs: outcome.attempts.map((attempt) =>
        attempt.worker.durationMs
        + attempt.checks.reduce((sum, check) => sum + check.result.durationMs, 0)
        + (attempt.reviewer?.durationMs ?? 0)),
    },
  };
}

export function outcomeExitCode(outcome: Outcome): number {
  return outcome.kind === "passed" ? 0 : 1;
}

export async function main(args = process.argv.slice(2)): Promise<number> {
  const json = args.includes("--json");
  const keep = args.includes("--keep");
  const positional = args.filter((arg) => !["--json", "--keep"].includes(arg));
  if (positional.includes("--help") || positional.includes("-h")) {
    help(json ? process.stderr : process.stdout);
    return 0;
  }
  const started = Date.now();
  let worktree: string | null = null;
  let tempParent: string | null = null;
  let branch: string | null = null;
  let base: string | null = null;
  let sourceRepo: string | null = null;
  let lastOutcome: Outcome | null = null;
  let interrupted = false;

  const cleanup = async (force = false): Promise<string | null> => {
    if (!worktree || (keep && !force) || !sourceRepo) return null;
    const path = worktree;
    const removed = await git(sourceRepo, ["worktree", "remove", "--force", path]);
    if (removed.exitCode !== 0) {
      return `could not remove isolated worktree; recover it at ${path}: ${removed.stderr || removed.stdout}`;
    }
    worktree = null;
    if (branch && base) {
      const tip = await git(sourceRepo, ["rev-parse", `refs/heads/${branch}`]);
      if (tip.exitCode === 0 && tip.stdout.trim() === base) {
        const deleted = await git(sourceRepo, ["branch", "-d", branch]);
        if (deleted.exitCode !== 0) {
          return `worktree removed, but temporary branch ${branch} could not be deleted: ${deleted.stderr || deleted.stdout}`;
        }
        branch = null;
      }
    }
    if (tempParent) {
      try { await rmdir(tempParent); }
      catch (error) {
        return `worktree removed, but temporary directory ${tempParent} could not be removed: ${error instanceof Error ? error.message : String(error)}`;
      }
      tempParent = null;
    }
    return null;
  };
  const onSignal = () => {
    if (interrupted) return;
    interrupted = true;
    terminateChildren();
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    const config = await loadConfig(positional[0]);
    sourceRepo = config.repo;
    const unsafe = await repositoryError(config.repo, !config.isolate);
    if (unsafe) throw new Error(unsafe);
    const head = await git(config.repo, ["rev-parse", "HEAD"]);
    if (head.exitCode !== 0 || !head.stdout.trim()) {
      throw new Error("could not resolve repository HEAD");
    }
    base = head.stdout.trim();
    const gitDir = await commonGitDir(config.repo);
    let runRepo = config.repo;
    if (config.isolate) {
      const id = `${Date.now().toString(36)}-${process.pid}-${randomUUID().slice(0, 8)}`;
      branch = `closedloop/${id}`;
      tempParent = await mkdtemp(join(tmpdir(), "closedloop-"));
      worktree = join(tempParent, "worktree");
      const added = await git(config.repo, ["worktree", "add", "-b", branch, worktree]);
      if (added.exitCode !== 0) throw new Error(`could not create isolated worktree: ${added.stderr}`);
      runRepo = worktree;
    }
    const guard = (runner: Runner): Runner => ({
      name: runner.name,
      async run(prompt, cwd, timeoutMs) {
        if (interrupted) throw new Error("interrupted");
        const result = await runner.run(prompt, cwd, timeoutMs);
        if (interrupted) throw new Error("interrupted");
        return result;
      },
    });
    const outcome = await loop({
      task: config.task,
      repo: runRepo,
      maxAttempts: config.maxAttempts,
      timeoutMs: config.timeoutSeconds * 1_000,
      worker: guard(commandRunner("worker", config.worker)),
      reviewer: guard(commandRunner("reviewer", config.reviewer)),
      checks: config.checks?.map((check) => guard(checkRunner(check))),
      collectEvidence: async (repo) => {
        if (interrupted) throw new Error("interrupted");
        const evidence = await collectEvidence(repo, base ?? "HEAD");
        if (interrupted) throw new Error("interrupted");
        return evidence;
      },
    });
    lastOutcome = outcome;
    let finalOutcome = outcome;
    if (outcome.kind !== "passed" && !keep) {
      const cleanupError = await cleanup();
      if (cleanupError) {
        finalOutcome = { kind: "aborted", reason: cleanupError, attempts: outcome.attempts };
      }
    }
    const log = await writeLog(gitDir, finalOutcome);
    if (json) {
      process.stdout.write(`${JSON.stringify(jsonReport(finalOutcome, branch, started))}\n`);
      process.stderr.write(`log: ${log}\n`);
      if (finalOutcome.kind === "aborted") process.stderr.write(`${finalOutcome.reason}\n`);
      if (finalOutcome.kind === "passed" && branch && worktree) {
        process.stderr.write(`Passing changes kept in ${worktree} on branch ${branch}.\n`);
        process.stderr.write(`After committing them, run: git merge ${branch}\n`);
      } else if (branch && !worktree) {
        process.stderr.write(`Branch ${branch} was retained because its tip moved beyond the original base.\n`);
      }
    } else {
      process.stderr.write(`${finalOutcome.kind}; log: ${log}\n`);
      if (finalOutcome.kind === "aborted") process.stderr.write(`${finalOutcome.reason}\n`);
      if (finalOutcome.kind === "passed" && branch && worktree) {
        process.stderr.write(`Passing changes kept in ${worktree} on branch ${branch}.\n`);
        process.stderr.write(`After committing them, run: git merge ${branch}\n`);
      } else if (keep && branch && worktree) {
        process.stderr.write(`Failed worktree kept in ${worktree} on branch ${branch}.\n`);
      } else if (branch && !worktree) {
        process.stderr.write(`Branch ${branch} was retained because its tip moved beyond the original base.\n`);
      }
    }
    return outcomeExitCode(finalOutcome);
  } catch (error) {
    const cleanupError = await cleanup(true);
    const original = error instanceof Error ? error.message : String(error);
    const message = [original, cleanupError].filter(Boolean).join("; ");
    if (json) {
      const aborted: Outcome = {
        kind: "aborted", reason: message, attempts: lastOutcome?.attempts ?? [],
      };
      const report = jsonReport(aborted, branch, started);
      process.stdout.write(`${JSON.stringify(report)}\n`);
    }
    process.stderr.write(`${message}\n`);
    return interrupted ? 130 : 1;
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }
}

function isEntrypoint(): boolean {
  if (!process.argv[1]) return false;
  try { return fileURLToPath(import.meta.url) === realpathSync(process.argv[1]); }
  catch { return false; }
}

if (isEntrypoint()) {
  void main().then((code) => { process.exitCode = code; })
    .catch(() => { process.exitCode = 1; });
}
