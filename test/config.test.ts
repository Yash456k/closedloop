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
    const path = await configFile({ worker: "worker {{prompt}}", reviewer: "reviewer {{prompt}}" });
    await expect(loadConfig(path)).rejects.toThrow(/task/);
  });

  it("names a negative maxAttempts before commands can run", async () => {
    const path = await configFile({
      task: "task",
      worker: "worker {{prompt}}",
      reviewer: "reviewer {{prompt}}",
      maxAttempts: -1,
    });
    await expect(loadConfig(path)).rejects.toThrow(/maxAttempts/);
  });

  it("rejects a prompt placeholder wrapped in shell quotes", async () => {
    const path = await configFile({
      task: "task",
      worker: "worker \"{{prompt}}\"",
      reviewer: "reviewer {{prompt}}",
    });
    await expect(loadConfig(path)).rejects.toThrow(/worker.*unquoted standalone token/);
  });
});
