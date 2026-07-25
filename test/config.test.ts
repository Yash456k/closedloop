import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";

async function configFile(value: unknown): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "closedloop-test-"));
  const path = join(directory, "closedloop.json");
  await writeFile(path, JSON.stringify(value));
  return path;
}

describe("config validation", () => {
  it("names a missing task before commands can run", async () => {
    const path = await configFile({
      worker: { command: "worker", args: ["{{prompt}}"] },
      reviewer: { command: "reviewer", args: ["{{prompt}}"] },
    });
    await expect(loadConfig(path)).rejects.toThrow(/task/);
  });

  it("names a negative maxAttempts before commands can run", async () => {
    const path = await configFile({
      task: "task",
      worker: { command: "worker", args: ["{{prompt}}"] },
      reviewer: { command: "reviewer", args: ["{{prompt}}"] },
      maxAttempts: -1,
    });
    await expect(loadConfig(path)).rejects.toThrow(/maxAttempts/);
  });

  it("rejects a prompt placeholder embedded in a longer argument", async () => {
    const path = await configFile({
      task: "task",
      worker: { command: "worker", args: ["prefix={{prompt}}"] },
      reviewer: { command: "reviewer", args: ["{{prompt}}"] },
    });
    await expect(loadConfig(path)).rejects.toThrow(/worker.*whole array element/);
  });

  it("rejects duplicate prompt placeholders", async () => {
    const path = await configFile({
      task: "task",
      worker: { command: "worker", args: ["{{prompt}}", "{{prompt}}"] },
      reviewer: { command: "reviewer", args: ["{{prompt}}"] },
    });
    await expect(loadConfig(path)).rejects.toThrow(/worker.*whole array element/);
  });

  it("rejects blank executable and check commands", async () => {
    const blankExecutable = await configFile({
      task: "task",
      worker: { command: "  ", args: ["{{prompt}}"] },
      reviewer: { command: "reviewer", args: ["{{prompt}}"] },
    });
    await expect(loadConfig(blankExecutable)).rejects.toThrow(/worker.command.*blank/);
    const blankCheck = await configFile({
      task: "task",
      worker: { command: "worker", args: ["{{prompt}}"] },
      reviewer: { command: "reviewer", args: ["{{prompt}}"] },
      checks: [" \n "],
    });
    await expect(loadConfig(blankCheck)).rejects.toThrow(/checks.0.*blank/);
    const quotedEmptyCheck = await configFile({
      task: "task",
      worker: { command: "worker", args: ["{{prompt}}"] },
      reviewer: { command: "reviewer", args: ["{{prompt}}"] },
      checks: ["''"],
    });
    await expect(loadConfig(quotedEmptyCheck)).rejects.toThrow(/checks.0.*blank/);
  });
});
