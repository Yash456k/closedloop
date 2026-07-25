import { describe, expect, it } from "vitest";
import { commandRunner, shellQuote } from "../src/runner.js";

describe("prompt substitution", () => {
  it("shell-quotes a task containing a single quote", () => {
    const quoted = shellQuote("don't delete; echo unsafe");
    expect(quoted).toBe(`'don'\"'\"'t delete; echo unsafe'`);
  });

  it("refuses a quoted placeholder without spawning a command", async () => {
    const runner = commandRunner("unsafe", "printf %s \"{{prompt}}\"");
    const result = await runner.run("$(echo injected)", process.cwd(), 100);
    expect(result.exitCode).toBeNull();
    expect(result.stderr).toContain("unquoted standalone token");
  });
});
