#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.js";
import { collectEvidence } from "./evidence.js";
import { loop, type Outcome } from "./loop.js";
import { commandRunner } from "./runner.js";
import { sh } from "./sh.js";

function help(): void {
  console.log("Usage: closedloop [config-path]\n\nDefaults to ./closedloop.json.");
}

async function safetyError(repo: string): Promise<string | null> {
  const inside = await sh("git rev-parse --is-inside-work-tree", repo, 30_000);
  if (inside.exitCode !== 0 || inside.stdout.trim() !== "true") {
    return "repo is not inside a git repository";
  }
  const status = await sh("git status --porcelain", repo, 30_000);
  if (status.exitCode !== 0) return "could not read git working tree status";
  if (status.stdout.trim()) return "git working tree is dirty; commit or stash changes first";
  return null;
}

async function writeLog(repo: string, outcome: Outcome): Promise<string> {
  const directory = join(repo, ".closedloop");
  await mkdir(directory, { recursive: true });
  const timestamp = new Date().toISOString().replaceAll(":", "-");
  const path = join(directory, `run-${timestamp}.json`);
  await writeFile(path, `${JSON.stringify(outcome, null, 2)}\n`, "utf8");
  return path;
}

/** Maps a loop outcome to the CLI's fail-closed process exit code. */
export function outcomeExitCode(outcome: Outcome): number {
  return outcome.kind === "passed" ? 0 : 1;
}

/** Runs the CLI and returns its process exit code. */
export async function main(args = process.argv.slice(2)): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    help();
    return 0;
  }
  try {
    const config = await loadConfig(args[0]);
    const unsafe = await safetyError(config.repo);
    if (unsafe) {
      console.error(unsafe);
      return 1;
    }
    const outcome = await loop({
      task: config.task,
      repo: config.repo,
      maxAttempts: config.maxAttempts,
      timeoutMs: config.timeoutSeconds * 1_000,
      worker: commandRunner("worker", config.worker),
      reviewer: commandRunner("reviewer", config.reviewer),
      collectEvidence,
    });
    const log = await writeLog(config.repo, outcome);
    console.log(`${outcome.kind}; log: ${log}`);
    return outcomeExitCode(outcome);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

function isEntrypoint(): boolean {
  if (!process.argv[1]) return false;
  try {
    return fileURLToPath(import.meta.url) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isEntrypoint()) {
  void main()
    .then((code) => { process.exitCode = code; })
    .catch(() => { process.exitCode = 1; });
}
