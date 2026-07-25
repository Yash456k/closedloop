import { access, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { sh } from "../src/sh.js";

describe("direct execution and timeout", () => {
  it("returns a failed result instead of throwing on a spawn error", async () => {
    const result = await sh("definitely-not-a-closedloop-command", [], process.cwd(), 100);
    expect(result.exitCode).toBeNull();
    expect(result.stderr).not.toBe("");
    expect(result.timedOut).toBe(false);
  });

  it.skipIf(process.platform === "win32")("kills the command's descendant process", async () => {
    const directory = await mkdtemp(join(tmpdir(), "closedloop-timeout-"));
    const marker = join(directory, "survived");
    const childScript = `setTimeout(() => require("node:fs").writeFileSync(${JSON.stringify(marker)}, "yes"), 250)`;
    const parentScript = `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(childScript)}]); setTimeout(()=>{}, 1000)`;
    const result = await sh(process.execPath, ["-e", parentScript], directory, 50);
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(result.timedOut).toBe(true);
    await expect(access(marker)).rejects.toThrow();
  });
});
