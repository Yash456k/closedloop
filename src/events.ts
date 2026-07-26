import { closeSync, fsyncSync, openSync, writeSync } from "node:fs";
import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";

export interface StoredEvent {
  ts: string; type: string; runId: string; job?: string; attempt?: number;
  [key: string]: unknown;
}

/** Opens an append-only, per-line durable NDJSON event writer. */
export async function eventWriter(path: string, runId: string, onWrite?: (event: StoredEvent) => void) {
  const file = openSync(path, "ax", 0o600);
  let closed = false;
  const append = (event: Omit<StoredEvent, "ts" | "runId">) => {
    if (closed) throw new Error("event stream is closed");
    const stored = { ts: new Date().toISOString(), ...event, runId } as StoredEvent;
    const line = Buffer.from(`${JSON.stringify(stored)}\n`);
    for (let offset = 0; offset < line.length;) {
      const written = writeSync(file, line, offset, line.length - offset);
      if (written < 1) throw new Error("could not append event");
      offset += written;
    }
    fsyncSync(file);
    onWrite?.(stored);
  };
  const close = () => {
    if (!closed) {
      try { closeSync(file); } finally { closed = true; }
    }
  };
  return {
    async write(event: Omit<StoredEvent, "ts" | "runId">) { append(event); },
    finish(event: Omit<StoredEvent, "ts" | "runId">) {
      append(event);
      try { close(); } catch { /* the final line was already fsynced: this is the commit point */ }
    },
    async close() { close(); },
  };
}

/** Reads the complete event lines currently stored, ignoring a partial tail. */
export async function readEvents(path: string): Promise<StoredEvent[]> {
  return parseEventLines(await readEventLines(path));
}

/** Parses complete records and rejects any corrupt or structurally ambiguous line. */
export function parseEventLines(lines: string[]): StoredEvent[] {
  const known = new Set([
    "run_started", "job_started", "attempt_started", "worker_started", "worker_exited",
    "checks_started", "check_result", "reviewer_started", "reviewer_exited", "verdict",
    "attempt_finished", "job_finished", "run_finished", "block_started", "block_finished",
  ]);
  const events = lines.map((line, index) => {
    let value: unknown;
    try { value = JSON.parse(line); }
    catch { throw new Error(`corrupt event stream: invalid JSON on line ${index + 1}`); }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error(`corrupt event stream: invalid event on line ${index + 1}`);
    }
    const event = value as Partial<StoredEvent>;
    if (typeof event.ts !== "string" || typeof event.type !== "string" || typeof event.runId !== "string") {
      throw new Error(`corrupt event stream: missing event fields on line ${index + 1}`);
    }
    if (!known.has(event.type)) throw new Error(`corrupt event stream: unknown event type on line ${index + 1}`);
    if (event.job !== undefined && typeof event.job !== "string") {
      throw new Error(`corrupt event stream: invalid job on line ${index + 1}`);
    }
    if (event.attempt !== undefined && (!Number.isInteger(event.attempt) || (event.attempt as number) < 1)) {
      throw new Error(`corrupt event stream: invalid attempt on line ${index + 1}`);
    }
    if (event.type === "run_started" && (!Number.isInteger(event.pid) || (event.pid as number) < 1)) {
      throw new Error(`corrupt event stream: invalid run PID on line ${index + 1}`);
    }
    const jobEvent = event.type !== "run_started" && event.type !== "run_finished";
    if (jobEvent && (typeof event.job !== "string" || !event.job)) {
      throw new Error(`corrupt event stream: missing job on line ${index + 1}`);
    }
    const attemptEvent = ![
      "run_started", "run_finished", "job_started", "job_finished", "block_started", "block_finished",
    ].includes(event.type);
    if (attemptEvent && (!Number.isInteger(event.attempt) || (event.attempt as number) < 1)) {
      throw new Error(`corrupt event stream: missing attempt on line ${index + 1}`);
    }
    const terminal = new Set(["passed", "exhausted", "limitCycle", "aborted"]);
    if ((event.type === "job_finished" || event.type === "run_finished") && !terminal.has(String(event.outcome))) {
      throw new Error(`corrupt event stream: invalid terminal outcome on line ${index + 1}`);
    }
    if (event.type === "attempt_finished" && !new Set(["pass", "fail"]).has(String(event.outcome))) {
      throw new Error(`corrupt event stream: invalid attempt outcome on line ${index + 1}`);
    }
    if (["worker_exited", "check_result", "reviewer_exited"].includes(event.type)) {
      if (!(event.exitCode === null || Number.isInteger(event.exitCode))
        || typeof event.timedOut !== "boolean" || typeof event.durationMs !== "number") {
        throw new Error(`corrupt event stream: invalid command result on line ${index + 1}`);
      }
    }
    if (event.type === "check_result" && (typeof event.command !== "string" || !event.command)) {
      throw new Error(`corrupt event stream: missing check command on line ${index + 1}`);
    }
    if (event.type === "verdict") {
      const verdict = event.verdict as { kind?: unknown } | undefined;
      if (!verdict || !new Set(["pass", "fail"]).has(String(verdict.kind)) || !Number.isInteger(event.repeat)) {
        throw new Error(`corrupt event stream: invalid verdict on line ${index + 1}`);
      }
    }
    if (event.type === "block_started" || event.type === "block_finished") {
      if (typeof event.kind !== "string" || !event.kind || typeof event.name !== "string" || !event.name
        || !Number.isInteger(event.stepIndex) || (event.stepIndex as number) < 1
        || (event.type === "block_finished" && typeof event.ok !== "boolean")) {
        throw new Error(`corrupt event stream: invalid block event on line ${index + 1}`);
      }
    }
    return event as StoredEvent;
  });
  if (events.length) {
    const runId = events[0]!.runId;
    if (events[0]!.type !== "run_started") throw new Error("corrupt event stream: run_started is not first");
    if (events.some((event) => event.runId !== runId)) throw new Error("corrupt event stream: runId changed");
    if (events.filter((event) => event.type === "run_started").length !== 1) {
      throw new Error("corrupt event stream: duplicate run_started");
    }
    const finished = events.findIndex((event) => event.type === "run_finished");
    if (finished >= 0 && finished !== events.length - 1) {
      throw new Error("corrupt event stream: run_finished is not last");
    }
  }
  return events;
}

/** Reads exact complete stored lines, excluding any incomplete tail. */
export async function readEventLines(path: string): Promise<string[]> {
  const text = await readFile(path, "utf8");
  const end = text.lastIndexOf("\n");
  return end < 0 ? [] : text.slice(0, end).split("\n").filter(Boolean);
}

/** Lists run identifiers newest first from a run storage directory. */
export async function listRunIds(directory: string): Promise<string[]> {
  try {
    const entries = await readdir(directory);
    const dated = await Promise.all(entries.map(async (id) => {
      try { return { id, mtime: (await stat(join(directory, id))).mtimeMs }; }
      catch { return { id, mtime: 0 }; }
    }));
    return dated.sort((a, b) => b.mtime - a.mtime).map((x) => x.id);
  } catch { return []; }
}

/** Tests process liveness without sending a signal. */
export function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

/** Derives the observable state of a stored run without waiting. */
export function runState(events: StoredEvent[]): "finished" | "running" | "crashed" {
  if (events.some((event) => event.type === "run_finished")) return "finished";
  const pid = events.find((event) => event.type === "run_started")?.pid;
  return typeof pid === "number" && pidAlive(pid) ? "running" : "crashed";
}
