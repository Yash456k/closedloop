import type { Command } from "./runner.js";
import type { Condition, StateView } from "./blocks.js";

function withFeedback(
  evaluate: (view: StateView) => Promise<{ passed: boolean; feedback?: string }>,
): Condition {
  const feedback = new WeakMap<StateView, string>();
  const condition = (async (view: StateView) => {
    const result = await evaluate(view);
    if (result.feedback === undefined) feedback.delete(view);
    else feedback.set(view, result.feedback);
    return result.passed;
  }) as Condition;
  condition.failureFeedback = async (view) => feedback.get(view);
  return condition;
}

/** Passes only when the latest step wrote an exact passing verdict file. */
export function verdictPassed(file = "verdict.json"): Condition {
  const condition = withFeedback(async (view) => {
    const body = await view.stepOut(-1, file);
    if (body === null) return { passed: false, feedback: `missing ${file}` };
    let value: unknown;
    try { value = JSON.parse(body); }
    catch { return { passed: false, feedback: `malformed ${file}` }; }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return { passed: false, feedback: `malformed ${file}` };
    }
    const verdict = value as { verdict?: unknown; feedback?: unknown };
    if (verdict.feedback !== undefined && typeof verdict.feedback !== "string") {
      return { passed: false, feedback: `malformed ${file}` };
    }
    if (verdict.verdict !== "pass") return {
      passed: false,
      feedback: typeof verdict.feedback === "string" && verdict.feedback.trim()
        ? verdict.feedback : `${file} verdict was not pass`,
    };
    return { passed: true };
  });
  condition.instructions = [
    "This loop is measured by a reviewer verdict file.",
    `If your step performs review, write exactly one JSON object to the step output file ${file}:`,
    '{ "verdict": "pass" | "fail", "feedback"?: string }',
    "Use fail for uncertainty. Printing a verdict is diagnostic only and cannot end the loop.",
  ].join("\n");
  return condition;
}

/** Passes only when every direct command exits successfully. */
export function checksPass(commands: readonly Command[]): Condition {
  return withFeedback(async (view) => {
    const failures: string[] = [];
    for (const command of commands) {
      const result = await view.runCommand(command);
      if (result.exitCode !== 0) failures.push([
        `check failed: ${[command.command, ...command.args].join(" ")}`,
        `exit code: ${String(result.exitCode)}`,
        result.output,
      ].filter(Boolean).join("\n"));
    }
    return failures.length ? { passed: false, feedback: failures.join("\n\n") } : { passed: true };
  });
}

/** Passes only when a repository-relative file exists. */
export function fileExists(path: string): Condition {
  return withFeedback(async (view) => ({
    passed: await view.exists(path),
    feedback: `required file does not exist: ${path}`,
  }));
}
