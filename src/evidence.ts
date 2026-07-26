import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sh } from "./sh.js";

/** Evidence collected from all tracked and untracked working-tree changes. */
export interface Evidence {
  diff: string;
  /** HEAD plus porcelain status, used to detect reviewer-side repository mutations. */
  state?: string;
}

/** Snapshots tracked and untracked content without touching the repository index. */
export async function snapshotTree(repo: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "closedloop-index-"));
  const index = join(directory, "index");
  const env = { GIT_INDEX_FILE: index };
  try {
    const read = await sh("git", ["read-tree", "HEAD"], repo, 30_000, env);
    if (read.exitCode !== 0) throw new Error(`could not initialize evidence snapshot: ${read.stderr}`);
    const add = await sh("git", ["add", "-A"], repo, 30_000, env);
    if (add.exitCode !== 0) throw new Error(`could not populate evidence snapshot: ${add.stderr}`);
    const tree = await sh("git", ["write-tree"], repo, 30_000, env);
    if (tree.exitCode !== 0 || !tree.stdout.trim()) throw new Error(`could not write evidence snapshot: ${tree.stderr}`);
    return tree.stdout.trim();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** Provides repository evidence relative to a content-tree baseline. */
export async function collectEvidence(repo: string, baseline: string): Promise<Evidence> {
  const current = await snapshotTree(repo);
  const result = await sh("git", ["diff", "--no-ext-diff", baseline, current, "--"], repo, 30_000);
  const head = await sh("git", ["rev-parse", "HEAD"], repo, 30_000);
  const status = await sh("git", ["status", "--porcelain=v1", "-z", "--untracked-files=all"], repo, 30_000);
  if (result.exitCode !== 0 || head.exitCode !== 0 || status.exitCode !== 0) return { diff: "" };
  return { diff: result.stdout, state: `${head.stdout.trim()}\0${status.stdout}` };
}
