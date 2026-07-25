import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { commandRunner, parseCheck } from "../src/runner.js";

describe("direct command execution", () => {
  it("passes hostile-looking prompts literally", async () => {
    const directory = await mkdtemp(join(tmpdir(), "closedloop-prompt-"));
    const output = join(directory, "prompt");
    const prompt = "; && $() `\nsecond line";
    const runner = commandRunner("worker", {
      command: process.execPath,
      args: ["-e", "require('node:fs').writeFileSync(process.argv[1], process.argv[2])", output, "{{prompt}}"],
    });
    const result = await runner.run(prompt, directory, 1_000);
    expect(result.exitCode).toBe(0);
    expect(await readFile(output, "utf8")).toBe(prompt);
  });

  it("refuses a placeholder embedded in an argument", async () => {
    const runner = commandRunner("unsafe", {
      command: "printf", args: ["prefix={{prompt}}"],
    });
    const result = await runner.run("unsafe", process.cwd(), 100);
    expect(result.exitCode).toBeNull();
    expect(result.stderr).toContain("whole array element");
  });

  it("refuses duplicate complete placeholders", async () => {
    const runner = commandRunner("unsafe", {
      command: "printf", args: ["{{prompt}}", "{{prompt}}"],
    });
    const result = await runner.run("unsafe", process.cwd(), 100);
    expect(result.exitCode).toBeNull();
  });

  it("parses basic quoting but rejects shell operators", () => {
    expect(parseCheck("npm test -- --runInBand")).toEqual({
      command: "npm", args: ["test", "--", "--runInBand"],
    });
    expect(parseCheck("printf 'hello world'")).toEqual({
      command: "printf", args: ["hello world"],
    });
    expect(parseCheck("npm test && echo bad")).toBeNull();
    expect(parseCheck("")).toBeNull();
  });
});
