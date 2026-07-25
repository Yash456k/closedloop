import { sh } from "./sh.js";

/** Evidence collected from all tracked and untracked working-tree changes. */
export interface Evidence {
  diff: string;
  /** HEAD plus porcelain status, used to detect reviewer-side repository mutations. */
  state?: string;
}

/** Provides repository evidence for an independent review. */
export async function collectEvidence(repo: string, baseline = "HEAD"): Promise<Evidence> {
  const intent = await sh("git", ["add", "-A", "--intent-to-add"], repo, 30_000);
  if (intent.exitCode !== 0) return { diff: "" };
  const result = await sh("git", ["diff", "--no-ext-diff", baseline, "--"], repo, 30_000);
  const head = await sh("git", ["rev-parse", "HEAD"], repo, 30_000);
  const status = await sh("git", ["status", "--porcelain=v1", "-z", "--untracked-files=all"], repo, 30_000);
  if (result.exitCode !== 0 || head.exitCode !== 0 || status.exitCode !== 0) return { diff: "" };
  return { diff: result.stdout, state: `${head.stdout.trim()}\0${status.stdout}` };
}
