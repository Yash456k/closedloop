import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { collectEvidence, snapshotTree } from "../src/evidence.js";
import { sh } from "../src/sh.js";

async function repository(): Promise<{ repo: string; baseline: string }> {
  const repo = await mkdtemp(join(tmpdir(), "closedloop-evidence-"));
  await sh("git", ["init", "-q"], repo, 5_000);
  await sh("git", ["config", "user.email", "test@example.invalid"], repo, 5_000);
  await sh("git", ["config", "user.name", "ClosedLoop Test"], repo, 5_000);
  await writeFile(join(repo, "file.txt"), "base\n");
  await sh("git", ["add", "file.txt"], repo, 5_000);
  await sh("git", ["commit", "-qm", "base"], repo, 5_000);
  const head = await sh("git", ["rev-parse", "HEAD"], repo, 5_000);
  return { repo, baseline: head.stdout.trim() };
}

describe("repository evidence", () => {
  it("captures staged and worker-committed changes against the run baseline", async () => {
    const { repo, baseline } = await repository();
    await writeFile(join(repo, "file.txt"), "staged\n");
    await sh("git", ["add", "file.txt"], repo, 5_000);

    const staged = await collectEvidence(repo, baseline);
    expect(staged.diff).toContain("+staged");
    const stagedState = staged.state;

    await sh("git", ["commit", "-qm", "worker commit"], repo, 5_000);
    const committed = await collectEvidence(repo, baseline);
    expect(committed.diff).toContain("+staged");
    expect(committed.state).not.toBe(stagedState);
  });

  it("snapshots tracked and untracked content without mutating the real index", async () => {
    const { repo } = await repository();
    await writeFile(join(repo, "untracked.txt"), "baseline\n");
    const before = await sh("git", ["status", "--porcelain=v1", "-z", "--untracked-files=all"], repo, 5_000);
    const baseline = await snapshotTree(repo);
    const after = await sh("git", ["status", "--porcelain=v1", "-z", "--untracked-files=all"], repo, 5_000);
    expect(after.stdout).toBe(before.stdout);
    expect((await sh("git", ["diff", "--cached", "--quiet"], repo, 5_000)).exitCode).toBe(0);
    expect((await collectEvidence(repo, baseline)).diff).toBe("");
  });
});
