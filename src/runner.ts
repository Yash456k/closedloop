import { sh } from "./sh.js";

export interface RunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
}

export interface Runner {
  readonly name: string;
  run(prompt: string, cwd: string, timeoutMs: number): Promise<RunResult>;
}

export interface Command {
  command: string;
  args: string[];
}

/** True only when every prompt placeholder occupies a whole argv element. */
export function isSafePromptCommand(command: Command): boolean {
  const containing = command.args.filter((arg) => arg.includes("{{prompt}}"));
  return containing.length === 1 && containing[0] === "{{prompt}}";
}

/** Creates a direct-exec prompt runner. */
export function commandRunner(name: string, spec: Command): Runner {
  const safe = isSafePromptCommand(spec);
  return {
    name,
    run(prompt, cwd, timeoutMs) {
      if (!safe) return Promise.resolve({
        exitCode: null, stdout: "", timedOut: false, durationMs: 0,
        stderr: 'args must contain "{{prompt}}" as a whole array element',
      });
      const args = spec.args.map((arg) => arg === "{{prompt}}" ? prompt : arg);
      return sh(spec.command, args, cwd, timeoutMs);
    },
  };
}

/** Parses a small, non-shell command language into executable and argv. */
export function parseCheck(input: string): Command | null {
  const args: string[] = [];
  let word = "";
  let quote: "'" | '"' | null = null;
  let active = false;
  for (let i = 0; i < input.length; i += 1) {
    const char = input[i]!;
    if (!quote && /\s/.test(char)) {
      if (active) { args.push(word); word = ""; active = false; }
      continue;
    }
    if (!quote && (char === "'" || char === '"')) { quote = char; active = true; continue; }
    if (quote && char === quote) { quote = null; continue; }
    if (char === "\\") {
      const next = input[i + 1];
      if (next === undefined) return null;
      word += next; active = true; i += 1; continue;
    }
    // Reject shell operators even though direct execution would make them inert.
    if (!quote && "|&;<>$`()".includes(char)) return null;
    word += char; active = true;
  }
  if (quote) return null;
  if (active) args.push(word);
  const [command, ...rest] = args;
  return command ? { command, args: rest } : null;
}

export function checkRunner(input: string): Runner {
  const parsed = parseCheck(input);
  return {
    name: input,
    run(_prompt, cwd, timeoutMs) {
      if (!parsed) return Promise.resolve({
        exitCode: null, stdout: "", timedOut: false, durationMs: 0,
        stderr: `invalid check command: ${input}`,
      });
      return sh(parsed.command, parsed.args, cwd, timeoutMs);
    },
  };
}
