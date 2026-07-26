import { readFile, realpath } from "node:fs/promises";
import { isAbsolute, relative as pathRelative, resolve } from "node:path";
import { z } from "zod";
import { isSafePromptCommand, parseCheck, type Command } from "./runner.js";

const command = z.object({
  command: z.string().refine((v) => v.trim().length > 0, "must not be blank"),
  args: z.array(z.string()),
}).strict().refine(isSafePromptCommand, {
  message: 'args must contain "{{prompt}}" as a whole array element; substring use is forbidden',
});
const check = z.string().refine((v) => parseCheck(v) !== null, "must be a valid non-blank direct command");
const settings = z.object({
  worker: command.optional(),
  reviewer: command.optional(),
  checks: z.array(check).optional(),
  maxAttempts: z.number().optional(),
  timeoutSeconds: z.number().positive().optional(),
  isolate: z.boolean().optional(),
  verbose: z.boolean().optional(),
  context: z.array(z.string().min(1)).optional(),
  constraints: z.array(z.string()).optional(),
  contextLimitBytes: z.number().int().positive().optional(),
}).strict();
const modern = z.object({
  repo: z.string().min(1).default("."),
  defaults: settings.optional(),
  jobs: z.array(settings.extend({
    name: z.string().trim().min(1), task: z.string().trim().min(1),
  }).strict()).min(1),
}).strict();
const flat = settings.extend({
  task: z.string().trim().min(1), repo: z.string().min(1).default("."),
  worker: command, reviewer: command.optional(),
}).strict();

export interface JobConfig {
  name: string; task: string; worker: Command; reviewer?: Command; checks: string[];
  maxAttempts: number; timeoutSeconds: number; isolate: boolean; verbose: boolean;
  context: string[]; contextText: string; constraints: string[]; contextLimitBytes: number;
}
export interface Config { repo: string; jobs: JobConfig[]; legacy: boolean }

function errorDetails(error: z.ZodError): string {
  return error.issues.map((i) => `${i.path.join(".") || "config"}: ${i.message}`).join("; ");
}

/** Loads, validates, merges, and eagerly reads all configured job context. */
export async function loadConfig(path = "./closedloop.json"): Promise<Config> {
  let input: unknown;
  try { input = JSON.parse(await readFile(path, "utf8")); }
  catch (error) { throw new Error(`config: ${error instanceof Error ? error.message : String(error)}`); }
  const isModern = typeof input === "object" && input !== null && "jobs" in input;
  const parsed = (isModern ? modern : flat).safeParse(input);
  if (!parsed.success) throw new Error(`invalid config: ${errorDetails(parsed.error)}`);
  const repo = resolve(parsed.data.repo);
  let realRepo: string;
  try { realRepo = await realpath(repo); }
  catch { throw new Error(`invalid config: repo not found: ${repo}`); }
  const rawJobs = isModern
    ? (parsed.data as z.infer<typeof modern>).jobs.map((job) => ({
      ...(parsed.data as z.infer<typeof modern>).defaults, ...job,
    }))
    : [{ ...(parsed.data as z.infer<typeof flat>), name: "default" }];
  const jobs: JobConfig[] = [];
  const names = new Set<string>();
  for (const raw of rawJobs) {
    const name = raw.name;
    if (names.has(name)) throw new Error(`invalid config: job ${name} has a duplicate name`);
    names.add(name);
    if (!raw.worker) throw new Error(`invalid config: job ${name} has no worker`);
    const maxAttempts = raw.maxAttempts ?? 3;
    if (maxAttempts < 1) throw new Error(`invalid config: job ${name} maxAttempts must be at least 1`);
    if (!Number.isInteger(maxAttempts)) throw new Error(`invalid config: job ${name} maxAttempts must be an integer`);
    const checks = raw.checks ?? [];
    if (!raw.reviewer && checks.length === 0) {
      throw new Error(`invalid config: job ${name} has no decider: set reviewer or checks`);
    }
    const limit = raw.contextLimitBytes ?? 60 * 1024;
    const context: string[] = raw.context ?? [];
    const bodies: string[] = [];
    for (const relative of context) {
      const target = resolve(repo, relative);
      if (isAbsolute(relative) || relative.startsWith("..") || relative.includes("\0")
          || relativePathEscapes(repo, target)) {
        throw new Error(`invalid config: job ${name} context path must be repo-relative: ${relative}`);
      }
      let body: string, realTarget: string;
      try { realTarget = await realpath(target); body = await readFile(realTarget, "utf8"); }
      catch { throw new Error(`invalid config: job ${name} context path not found: ${relative}`); }
      if (relativePathEscapes(realRepo, realTarget)) {
        throw new Error(`invalid config: job ${name} context path escapes repo via symlink: ${relative}`);
      }
      bodies.push(`BEGIN CONTEXT FILE ${relative}\n${body}\nEND CONTEXT FILE ${relative}`);
    }
    const constraints = raw.constraints ?? [];
    const contextText = [
      "BEGIN CLOSEDLOOP INJECTED CONTEXT",
      ...bodies,
      constraints.length ? `BEGIN CONSTRAINTS\n${constraints.map((x) => `- ${x}`).join("\n")}\nEND CONSTRAINTS` : "",
      "END CLOSEDLOOP INJECTED CONTEXT",
    ].filter(Boolean).join("\n\n");
    if (Buffer.byteLength(contextText) > limit) {
      throw new Error(`invalid config: job ${name} complete context block exceeds contextLimitBytes (${limit})`);
    }
    jobs.push({
      name, task: raw.task, worker: raw.worker, reviewer: raw.reviewer, checks,
      maxAttempts, timeoutSeconds: raw.timeoutSeconds ?? 300,
      isolate: raw.isolate ?? true, verbose: raw.verbose ?? false, context,
      contextText, constraints, contextLimitBytes: limit,
    });
  }
  return { repo, jobs, legacy: !isModern };
}

function relativePathEscapes(repo: string, target: string): boolean {
  const value = pathRelative(repo, target);
  return value === ".." || value.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`);
}
