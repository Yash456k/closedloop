#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.js";
import { eventWriter, listRunIds, parseEventLines, readEventLines, readEvents, runState, type StoredEvent } from "./events.js";
import { collectEvidence, snapshotTree } from "./evidence.js";
import { agent, type BlockEvent } from "./blocks.js";
import { executeJob, type Outcome } from "./loop.js";
import { checkRunner, commandRunner, type RunResult, type Runner } from "./runner.js";
import { sh, terminateChildren } from "./sh.js";

export const EXIT = { passed: 0, exhausted: 2, limitCycle: 3, aborted: 4, config: 5 } as const;
interface JsonReport {
  outcome: Outcome["kind"]; attempts: number; branch: string | null;
  timings: { totalMs: number; attemptsMs: number[] };
}
const help = (stream: NodeJS.WritableStream = process.stdout) => stream.write(
  "Usage: closedloop [--json] [--keep] [--quiet] [config-path]\n"
  + "       closedloop runs|status [runId]|watch [runId] [--json]\n\n"
  + "--quiet  Suppress live progress and the watch hint.\n"
  + "Config option verbose stores fuller run-log details; it does not control terminal output.\n",
);
const git = (repo: string, args: string[]) => sh("git", args, repo, 30_000);
async function gitDir(repo: string): Promise<string> {
  const r = await git(repo, ["rev-parse", "--git-common-dir"]);
  if (r.exitCode !== 0 || !r.stdout.trim()) throw new Error("could not locate git metadata");
  return isAbsolute(r.stdout.trim()) ? r.stdout.trim() : resolve(repo, r.stdout.trim());
}
async function repositoryError(repo: string, clean: boolean) {
  const inside = await git(repo, ["rev-parse", "--is-inside-work-tree"]);
  if (inside.exitCode !== 0 || inside.stdout.trim() !== "true") return "repo is not inside a git repository";
  if (!clean) return null;
  const status = await git(repo, ["status", "--porcelain"]);
  return status.exitCode !== 0 ? "could not read git working tree status"
    : status.stdout.trim() ? "git working tree is dirty; commit or stash changes first" : null;
}
function bounded(value: string, verbose: boolean) {
  const bytes = Buffer.byteLength(value);
  if (verbose) return { body: value, bytes, truncated: false };
  if (bytes > 1024) return {
    head: Buffer.from(value).subarray(0, 1024).toString("utf8"), bytes, truncated: true,
  };
  return { bytes, omitted: true };
}
function eventData(event: BlockEvent, verbose: boolean): Record<string, unknown> {
  const copy = { ...event };
  const result = copy.result as RunResult | undefined;
  const prompt = typeof copy.prompt === "string" ? copy.prompt : undefined;
  const diff = typeof copy.diff === "string" ? copy.diff : undefined;
  const verdict = copy.verdict as { kind?: string; feedback?: string } | undefined;
  delete copy.result;
  delete copy.prompt;
  delete copy.diff;
  if (result) Object.assign(copy, {
    exitCode: result.exitCode, timedOut: result.timedOut, durationMs: result.durationMs,
    stdout: bounded(result.stdout, verbose), stderr: bounded(result.stderr, verbose),
  });
  if (prompt !== undefined) copy.prompt = bounded(prompt, verbose);
  if (diff !== undefined) copy.diff = bounded(diff, verbose);
  if (verdict?.feedback !== undefined) copy.verdict = {
    kind: verdict.kind, feedback: bounded(verdict.feedback, verbose),
  };
  return copy;
}
function report(outcome: Outcome, branch: string | null, started: number): JsonReport {
  return { outcome: outcome.kind, attempts: outcome.attempts.length, branch, timings: {
    totalMs: Date.now() - started, attemptsMs: outcome.attempts.map((a) =>
      a.worker.durationMs + a.checks.reduce((n, c) => n + c.result.durationMs, 0) + (a.reviewer?.durationMs ?? 0)),
  } };
}
export function outcomeExitCode(outcome: Outcome): number {
  return outcome.kind === "passed" ? EXIT.passed : outcome.kind === "exhausted" ? EXIT.exhausted
    : outcome.kind === "limitCycle" ? EXIT.limitCycle : EXIT.aborted;
}
function progressLine(event: StoredEvent, state: { started: number; attempts: number }): string {
  const prefix = event.attempt ? `[${event.attempt}] ` : "";
  const label = (value: unknown) => String(value ?? "").replace(/\s+/g, " ").trim();
  const seconds = (value: unknown) => `${(Number(value) / 1000).toFixed(1)}s`;
  const exited = () => `${prefix}${event.type} exit=${String(event.exitCode)} ${seconds(event.durationMs)}`;
  switch (event.type) {
    case "run_started": return `run ${event.runId} started · follow with: closedloop watch ${event.runId}`;
    case "run_finished": return `run finished: ${label(event.outcome)} (${state.attempts} ${state.attempts === 1 ? "attempt" : "attempts"}, ${seconds(Date.now() - state.started)})`;
    case "job_started": return `job ${label(event.job)} started`;
    case "job_finished": return `job ${label(event.job)} finished: ${label(event.outcome)}`;
    case "attempt_started": state.attempts += 1; return `${prefix}attempt_started`;
    case "attempt_finished": return `${prefix}attempt_finished ${label(event.outcome)}`;
    case "worker_exited": case "reviewer_exited": return exited();
    case "check_result": return `${prefix}check_result ${label(event.command)} exit=${String(event.exitCode)} ${seconds(event.durationMs)}`;
    case "verdict": return `${prefix}verdict ${label((event.verdict as { kind?: unknown } | undefined)?.kind)}`;
    case "block_started": return `${prefix}block_started ${label(event.kind)} ${label(event.name)} step=${String(event.stepIndex)}`;
    case "block_finished": return `${prefix}block_finished ${label(event.kind)} ${label(event.name)} ok=${String(event.ok)}`;
    default: return `${prefix}${event.type}`;
  }
}
async function inspect(args: string[], json: boolean): Promise<number> {
  let root: string;
  try { root = join(await gitDir(process.cwd()), "closedloop", "runs"); }
  catch (e) { process.stderr.write(`${(e as Error).message}\n`); return EXIT.config; }
  try { return await inspectStored(root, args, json); }
  catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return EXIT.aborted;
  }
}
async function inspectStored(root: string, args: string[], json: boolean): Promise<number> {
  const command = args[0]!;
  const ids = await listRunIds(root);
  if (command === "runs") {
    const rows = await Promise.all(ids.map(async (id) => {
      const events = await readEvents(join(root, id, "events.ndjson"));
      return { id, started: events[0]?.ts ?? null, state: runState(events),
        jobs: events.filter((e) => e.type === "job_started").map((e) => e.job) };
    }));
    process.stdout.write(json ? `${JSON.stringify(rows)}\n` : rows.map((r) =>
      `${r.id}\t${r.started ?? "-"}\t${r.state}\t${r.jobs.join(",")}`).join("\n") + (rows.length ? "\n" : ""));
    return 0;
  }
  const id = args[1] ?? ids[0];
  if (!id) { process.stderr.write("no runs found\n"); return EXIT.config; }
  if (!ids.includes(id)) { process.stderr.write(`run not found: ${id}\n`); return EXIT.config; }
  const path = join(root, id, "events.ndjson");
  if (command === "status") {
    const events = await readEvents(path);
    const value = { id, state: runState(events), events: events.length,
      jobs: events.filter((e) => e.type === "job_finished").map((e) => ({ name: e.job, outcome: e.outcome })) };
    process.stdout.write(json ? `${JSON.stringify(value)}\n` : `${value.id}\t${value.state}\t${value.events} events\n`);
    return 0;
  }
  let seen = 0;
  const display = (lines: string[], from: number) => {
    for (const line of lines.slice(from)) {
      if (json) process.stdout.write(`${line}\n`);
      else {
        const event = JSON.parse(line) as Awaited<ReturnType<typeof readEvents>>[number];
        process.stdout.write(`${event.ts} ${event.type}${event.job ? ` ${event.job}` : ""}${event.attempt ? ` attempt=${event.attempt}` : ""}\n`);
      }
    }
  };
  for (;;) {
    const lines = await readEventLines(path);
    if (lines.length < seen) throw new Error("corrupt event stream: stored events were removed");
    const events = parseEventLines(lines);
    display(lines, seen);
    seen = lines.length;
    if (events.some((e) => e.type === "run_finished")) return 0;
    if (runState(events) === "crashed") {
      const finalLines = await readEventLines(path);
      if (finalLines.length < seen) throw new Error("corrupt event stream: stored events were removed");
      const finalEvents = parseEventLines(finalLines);
      display(finalLines, seen);
      if (finalEvents.some((e) => e.type === "run_finished")) return 0;
      return EXIT.aborted;
    }
    await new Promise((done) => setTimeout(done, 200));
  }
}

/** Executes the CLI and returns its documented process exit code. */
export async function main(args = process.argv.slice(2)): Promise<number> {
  const json = args.includes("--json"), keep = args.includes("--keep"), quiet = args.includes("--quiet");
  const positional = args.filter((x) => !["--json", "--keep", "--quiet"].includes(x));
  if (positional.includes("--help") || positional.includes("-h")) { help(json ? process.stderr : process.stdout); return 0; }
  if (["runs", "status", "watch"].includes(positional[0] ?? "")) return inspect(positional, json);
  const started = Date.now();
  let worktree: string | null = null, tempParent: string | null = null, branch: string | null = null;
  let base = "", sourceRepo = "", interrupted = false, runStarted = false;
  let runId = "";
  let logPath: string | null = null;
  let writer: Awaited<ReturnType<typeof eventWriter>> | null = null;
  const outcomes: Outcome[] = [];
  const workspaceMarkers = new Map<string, string>();
  const secureDirectory = async (path: string) => {
    await mkdir(path, { recursive: true, mode: 0o700 });
    await chmod(path, 0o700);
  };
  const cleanup = async (force = false) => {
    if ((keep && !force) || !sourceRepo) return null;
    const failures: string[] = [];
    if (worktree) {
      const path = worktree;
      const removed = await git(sourceRepo, ["worktree", "remove", "--force", path]);
      if (removed.exitCode !== 0) return `could not remove isolated worktree ${path}; recover it manually: ${removed.stderr}`;
      worktree = null;
    }
    if (branch) {
      const tip = await git(sourceRepo, ["rev-parse", `refs/heads/${branch}`]);
      if (tip.exitCode === 0 && tip.stdout.trim() === base) {
        const deleted = await git(sourceRepo, ["branch", "-d", branch]);
        if (deleted.exitCode === 0) branch = null;
        else failures.push(`could not delete isolated branch ${branch}: ${deleted.stderr}`);
      } else if (tip.exitCode !== 0) failures.push(`could not inspect isolated branch ${branch}: ${tip.stderr}`);
    }
    if (tempParent) {
      try { await rmdir(tempParent); tempParent = null; }
      catch (error) { failures.push(`could not remove temporary directory ${tempParent}: ${error instanceof Error ? error.message : String(error)}`); }
    }
    return failures.length ? failures.join("; ") : null;
  };
  const signal = () => { interrupted = true; terminateChildren(); };
  const requireActive = () => { if (interrupted) throw new Error("interrupted"); };
  const requireGit = async (repo: string, args: string[], message: string) => {
    const result = await git(repo, args);
    if (result.exitCode !== 0) throw new Error(`${message}: ${result.stderr}`);
    return result.stdout.trim();
  };
  const workspaceMarker = async (repo: string) => {
    const tree = await snapshotTree(repo);
    const head = await git(repo, ["rev-parse", "HEAD"]);
    const status = await git(repo, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
    if (head.exitCode !== 0 || status.exitCode !== 0) throw new Error("could not measure workspace before isolation switch");
    return { tree, marker: JSON.stringify([tree, head.stdout.trim(), status.stdout]) };
  };
  const ensureWorktree = async () => {
    if (worktree) return worktree;
    branch = `closedloop/${runId}`;
    tempParent = await mkdtemp(join(tmpdir(), "closedloop-"));
    worktree = join(tempParent, "worktree");
    await requireGit(sourceRepo, ["worktree", "add", "-b", branch, worktree], "could not create isolated worktree");
    workspaceMarkers.set(worktree, (await workspaceMarker(worktree)).marker);
    return worktree;
  };
  const syncWorkspace = async (from: string, to: string) => {
    if (from === to) return;
    const source = await workspaceMarker(from);
    const target = await workspaceMarker(to);
    const expected = workspaceMarkers.get(to);
    if (expected !== undefined && target.marker !== expected) {
      throw new Error(`target workspace changed while inactive; refusing to overwrite ${to}`);
    }
    if (to === worktree) {
      const head = await requireGit(from, ["rev-parse", "HEAD"], "could not resolve source HEAD while switching isolation");
      await requireGit(to, ["reset", "--hard", head], "could not align isolated worktree");
    } else {
      await requireGit(to, ["reset", "--hard", "HEAD"], "could not reset direct workspace");
    }
    await requireGit(to, ["clean", "-fd"], "could not clean target workspace");
    await requireGit(to, ["read-tree", "--reset", "-u", source.tree], "could not transfer accumulated job content");
    await requireGit(to, ["reset", "--mixed", "HEAD"], "could not restore an unstaged target workspace");
    workspaceMarkers.set(from, source.marker);
    workspaceMarkers.set(to, (await workspaceMarker(to)).marker);
  };
  process.once("SIGINT", signal); process.once("SIGTERM", signal);
  try {
    const config = await loadConfig(positional[0]); sourceRepo = config.repo;
    const unsafe = await repositoryError(config.repo, config.jobs.some((job) => !job.isolate));
    if (unsafe) throw new Error(unsafe);
    const head = await git(config.repo, ["rev-parse", "HEAD"]); base = head.stdout.trim();
    if (head.exitCode !== 0 || !base) throw new Error("could not resolve repository HEAD");
    const common = await gitDir(config.repo);
    runId = `${Date.now().toString(36)}-${process.pid}-${randomUUID().slice(0, 8)}`;
    const storage = join(common, "closedloop");
    const runs = join(storage, "runs");
    const runDir = join(runs, runId);
    logPath = join(storage, "logs", `run-${runId}.json`);
    await secureDirectory(storage); await secureDirectory(runs); await secureDirectory(runDir);
    const progress = { started, attempts: 0 };
    writer = await eventWriter(join(runDir, "events.ndjson"), runId,
      quiet ? undefined : (event) => process.stderr.write(`${progressLine(event, progress)}\n`));
    await writer.write({ type: "run_started", pid: process.pid });
    runStarted = true;
    workspaceMarkers.set(sourceRepo, (await workspaceMarker(sourceRepo)).marker);
    let activeRepo: string | null = null;
    for (const job of config.jobs) {
      requireActive();
      const runRepo = job.isolate ? await ensureWorktree() : sourceRepo;
      requireActive();
      if (activeRepo) await syncWorkspace(activeRepo, runRepo);
      requireActive();
      activeRepo = runRepo;
      await writer.write({ type: "job_started", job: job.name });
      const jobBaseline = await snapshotTree(runRepo);
      requireActive();
      const guard = (r: Runner): Runner => ({ name: r.name, async run(prompt, cwd, timeout) {
        if (interrupted) throw new Error("interrupted"); const result = await r.run(prompt, cwd, timeout);
        if (interrupted) throw new Error("interrupted"); return result;
      } });
      const agentContext = job.contextText;
      const workerDefinition = agent(`${job.name}:worker`, { ...job.worker, context: agentContext });
      const reviewerDefinition = job.reviewer
        ? agent(`${job.name}:reviewer`, { ...job.reviewer, context: agentContext }) : undefined;
      const outcome = await executeJob({
        task: job.task, repo: runRepo, runId, runDir,
        maxAttempts: job.maxAttempts, timeoutMs: job.timeoutSeconds * 1000,
        worker: workerDefinition,
        reviewer: reviewerDefinition,
        resolveRunner: (definition) => guard(commandRunner(definition.name, {
          command: definition.command, args: [...definition.args],
        })),
        checks: job.checks.map((c) => guard(checkRunner(c))),
        collectEvidence: (repo) => collectEvidence(repo, jobBaseline),
        event: async (event) => writer!.write({ ...eventData(event, job.verbose), job: job.name } as never),
      });
      requireActive();
      outcomes.push(outcome);
      await writer.write({ type: "job_finished", job: job.name, outcome: outcome.kind });
      if (outcome.kind !== "passed") break;
    }
    const last = outcomes.at(-1);
    let final: Outcome = last
      ? { ...last, attempts: outcomes.flatMap((outcome) => outcome.attempts) }
      : { kind: "aborted", reason: "no jobs ran", attempts: [] };
    requireActive();
    if (final.kind === "passed" && worktree && activeRepo === sourceRepo) {
      await syncWorkspace(sourceRepo, worktree);
      requireActive();
    }
    if (final.kind !== "passed" && !keep) {
      const error = await cleanup(); if (error) final = { kind: "aborted", reason: error, attempts: final.attempts };
    }
    const logDir = dirname(logPath); await secureDirectory(logDir);
    const log = logPath;
    await writeFile(log, `${JSON.stringify(final, null, 2)}\n`, { mode: 0o600 }); await chmod(log, 0o600);
    requireActive();
    writer.finish({ type: "run_finished", outcome: final.kind });
    writer = null;
    process.removeListener("SIGINT", signal); process.removeListener("SIGTERM", signal);
    if (json) process.stdout.write(`${JSON.stringify(report(final, branch, started))}\n`);
    process.stderr.write(`${final.kind}\nlog: ${log}\n`);
    if (final.kind === "passed" && branch && worktree) process.stderr.write(`Passing changes kept in ${worktree} on branch ${branch}.\nAfter committing them, run: git merge ${branch}\n`);
    else if (branch && !worktree) process.stderr.write(`Branch ${branch} was retained because its tip moved beyond the original base.\n`);
    return outcomeExitCode(final);
  } catch (error) {
    let cleanupFailure: string | null;
    try { cleanupFailure = await cleanup(true); }
    catch (cleanupError) {
      cleanupFailure = `cleanup threw: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`;
    }
    let reason = interrupted ? "aborted by signal" : error instanceof Error ? error.message : String(error);
    if (cleanupFailure) reason += `; cleanup failed: ${cleanupFailure}`;
    if (writer) {
      try {
        writer.finish({ type: "run_finished", outcome: "aborted", reason });
        writer = null;
        process.removeListener("SIGINT", signal); process.removeListener("SIGTERM", signal);
      } catch (writeError) {
        reason += `; could not write run_finished event: ${writeError instanceof Error ? writeError.message : String(writeError)}`;
      }
      if (writer) {
        try { await writer.close(); }
        catch (closeError) { reason += `; could not close event stream: ${closeError instanceof Error ? closeError.message : String(closeError)}`; }
        writer = null;
      }
    }
    const aborted: Outcome = { kind: "aborted", reason, attempts: outcomes.flatMap((o) => o.attempts) };
    let abortedLog: string | null = null;
    if (logPath) {
      try {
        await secureDirectory(dirname(logPath));
        await writeFile(logPath, `${JSON.stringify(aborted, null, 2)}\n`, { mode: 0o600 });
        await chmod(logPath, 0o600);
        abortedLog = logPath;
      }
      catch (logError) { reason += `; could not write aborted log: ${logError instanceof Error ? logError.message : String(logError)}`; aborted.reason = reason; }
    }
    if (json) process.stdout.write(`${JSON.stringify(report(aborted, branch, started))}\n`);
    process.stderr.write(`${reason}\n`);
    if (abortedLog) process.stderr.write(`log: ${abortedLog}\n`);
    return interrupted || runStarted ? EXIT.aborted : EXIT.config;
  } finally {
    if (writer) { try { await writer.close(); } catch { /* main has already selected a fail-closed result */ } }
    process.removeListener("SIGINT", signal); process.removeListener("SIGTERM", signal);
  }
}
function isEntrypoint() {
  if (!process.argv[1]) return false;
  try { return fileURLToPath(import.meta.url) === realpathSync(process.argv[1]); } catch { return false; }
}
if (isEntrypoint()) void main().then((code) => { process.exitCode = code; }).catch(() => { process.exitCode = EXIT.aborted; });
