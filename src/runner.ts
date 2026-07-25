import { sh } from "./sh.js";

/** Captured result of running a worker, reviewer, or support command. */
export interface RunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
}

/** Anything that can be given a prompt and produce output. */
export interface Runner {
  readonly name: string;
  run(prompt: string, cwd: string, timeoutMs: number): Promise<RunResult>;
}

/** Quotes one value as a single POSIX shell argument. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\"'\"'`)}'`;
}

/** Identifies templates where prompt quoting remains a shell argument boundary. */
export function isSafePromptTemplate(template: string): boolean {
  const placeholders = [...template.matchAll(/\{\{prompt\}\}/g)].length;
  const standalone = [...template.matchAll(/(?:^|\s)\{\{prompt\}\}(?=\s|$)/g)].length;
  return placeholders > 0 && placeholders === standalone;
}

/** Creates the command-backed runner used by the CLI. */
export function commandRunner(name: string, template: string): Runner {
  const safeTemplate = isSafePromptTemplate(template);
  return {
    name,
    run(prompt, cwd, timeoutMs) {
      if (!safeTemplate) {
        return Promise.resolve({
          exitCode: null,
          stdout: "",
          stderr: "command template must contain {{prompt}} as an unquoted standalone token",
          timedOut: false,
          durationMs: 0,
        });
      }
      return sh(template.replaceAll("{{prompt}}", shellQuote(prompt)), cwd, timeoutMs);
    },
  };
}
