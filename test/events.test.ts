import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseEventLines, readEventLines, readEvents, runState, type StoredEvent } from "../src/events.js";

const event = (type: string, extra: Record<string, unknown> = {}): StoredEvent => ({
  ts: new Date(0).toISOString(), type, runId: "run", ...extra,
});

describe("stored run state", () => {
  it("reports crashed immediately when run_finished is absent and PID is dead", () => {
    expect(runState([event("run_started", { pid: 2_147_483_647 })])).toBe("crashed");
  });

  it("gives run_finished precedence over PID liveness", () => {
    expect(runState([
      event("run_started", { pid: process.pid }),
      event("run_finished"),
    ])).toBe("finished");
  });

  it("returns exact complete NDJSON lines and ignores an incomplete tail", async () => {
    const directory = await mkdtemp(join(tmpdir(), "closedloop-events-"));
    const path = join(directory, "events.ndjson");
    const exact = '{ "type" : "one", "value":1 }';
    await writeFile(path, `${exact}\n{"type":"partial"`);
    expect(await readEventLines(path)).toEqual([exact]);
    await writeFile(path, `${exact}\n{"type":"partial"}\n`);
    expect(await readEventLines(path)).toEqual([exact, '{"type":"partial"}']);
  });

  it("rejects malformed complete records instead of silently dropping ambiguity", async () => {
    const directory = await mkdtemp(join(tmpdir(), "closedloop-events-"));
    const path = join(directory, "events.ndjson");
    await writeFile(path, `${JSON.stringify(event("run_started", { pid: process.pid }))}\nnot-json\n`);
    await expect(readEvents(path)).rejects.toThrow(/corrupt event stream.*line 2/i);
  });

  it("rejects structurally incomplete terminal, command, and block events", () => {
    const started = JSON.stringify(event("run_started", { pid: 1 }));
    expect(() => parseEventLines([started, JSON.stringify(event("run_finished"))]))
      .toThrow(/terminal outcome/i);
    expect(() => parseEventLines([started, JSON.stringify(event("worker_exited", {
      job: "job", attempt: 1,
    }))])).toThrow(/command result/i);
    expect(() => parseEventLines([started, JSON.stringify(event("block_started", {
      job: "job", kind: "run", name: "worker",
    }))])).toThrow(/block event/i);
    expect(parseEventLines([started, JSON.stringify(event("block_finished", {
      job: "job", attempt: 1, kind: "run", name: "worker", stepIndex: 1, ok: true,
    }))])).toHaveLength(2);
  });
});
