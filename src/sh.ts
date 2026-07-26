import { spawn } from "node:child_process";
import type { RunResult } from "./runner.js";

const children = new Set<ReturnType<typeof spawn>>();

/** Stops all commands started by this process, including their descendants. */
export function terminateChildren(): void {
  for (const child of children) {
    if (!child.pid) continue;
    try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
  }
}

/** Runs one executable directly. No shell parsing or expansion is performed. */
export function sh(
  executable: string,
  args: readonly string[],
  cwd: string,
  timeoutMs: number,
  envOverride: Readonly<Record<string, string>> = {},
): Promise<RunResult> {
  return new Promise((resolve) => {
    const started = Date.now();
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(executable, args, {
        cwd,
        shell: false,
        detached: true,
        env: { ...process.env, ...envOverride },
        stdio: ["ignore", "pipe", "pipe"],
      });
      children.add(child);
    } catch (error) {
      resolve({
        exitCode: null, stdout, timedOut: false,
        stderr: error instanceof Error ? error.message : String(error),
        durationMs: Date.now() - started,
      });
      return;
    }
    child.stdout?.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) {
        try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
      }
    }, timeoutMs);
    const finish = (exitCode: number | null, error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      children.delete(child);
      if (error) stderr += `${stderr ? "\n" : ""}${error.message}`;
      resolve({ exitCode, stdout, stderr, timedOut, durationMs: Date.now() - started });
    };
    child.on("error", (error) => finish(null, error));
    child.on("close", (code) => finish(code));
  });
}
