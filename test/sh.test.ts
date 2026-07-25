import { access, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { shellQuote } from "../src/runner.js";
import { sh } from "../src/sh.js";

describe("shell timeout", () => {
  it("returns a failed result instead of throwing on a spawn error", async () => {
    const result = await sh("printf '\0'", process.cwd(), 100);
    expect(result.exitCode).toBeNull();
    expect(result.stderr).toMatch(/null bytes/i);
    expect(result.timedOut).toBe(false);
  });

  it.skipIf(process.platform === "win32")("kills the command's descendant process", async () => {
    const directory = await mkdtemp(join(tmpdir(), "closedloop-timeout-"));
    const marker = join(directory, "survived");
    const script = `setTimeout(() => require("node:fs").writeFileSync(${JSON.stringify(marker)}, "yes"), 250)`;
    const command = `${shellQuote(process.execPath)} -e ${shellQuote(script)}`;

    const result = await sh(command, directory, 50);
    await new Promise((resolve) => setTimeout(resolve, 350));

    expect(result.timedOut).toBe(true);
    await expect(access(marker)).rejects.toThrow();
  });
});