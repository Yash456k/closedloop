import { agent, run, seq, loop, verdictPassed } from "../src/index.js";
import { pathToFileURL } from "node:url";

const worker = agent("worker", {
  command: "codex",
  args: ["exec", "--sandbox", "workspace-write", "{{prompt}}"],
});
const reviewer = agent("reviewer", {
  command: "codex",
  args: ["exec", "{{prompt}}"],
});

const workflow = loop({
  body: seq([run(worker), run(reviewer)]),
  until: verdictPassed(),
  max: 3,
});

export default workflow;

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const task = process.argv.slice(2).join(" ").trim();
  if (!task) throw new Error("usage: tsx examples/review-loop.ts <task>");
  const { execute } = await import("../src/index.js");
  const result = await execute(workflow, { task, worktree: process.cwd() });
  process.stdout.write(`${JSON.stringify({ ok: result.ok, runId: result.runId, steps: result.steps.length })}\n`);
  process.exitCode = result.ok ? 0 : 2;
}
