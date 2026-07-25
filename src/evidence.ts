import { sh } from "./sh.js";

/** Evidence collected from all tracked and untracked working-tree changes. */
export interface Evidence {
  diff: string;
}

/** Provides repository evidence for an independent review. */
export async function collectEvidence(repo: string): Promise<Evidence> {
  const intent = await sh("git add -A --intent-to-add", repo, 30_000);
  if (intent.exitCode !== 0) return { diff: "" };
  const result = await sh("git diff --no-ext-diff", repo, 30_000);
  return { diff: result.exitCode === 0 ? result.stdout : "" };
}
