import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";
import { isSafePromptCommand, parseCheck, type Command } from "./runner.js";

const command = z.object({
  command: z.string().refine((value) => value.trim().length > 0, "must not be blank"),
  args: z.array(z.string()),
}).strict().refine(
  isSafePromptCommand,
  { message: 'args must contain "{{prompt}}" as a whole array element; substring use is forbidden' },
);

const configSchema = z.object({
  task: z.string().min(1),
  repo: z.string().min(1).default("."),
  maxAttempts: z.number().int().positive().default(3),
  timeoutSeconds: z.number().positive().default(300),
  worker: command,
  reviewer: command,
  checks: z.array(z.string().refine(
    (value) => parseCheck(value) !== null,
    "must be a valid non-blank direct command",
  )).optional(),
  isolate: z.boolean().default(true),
}).strict();

export interface Config {
  task: string;
  repo: string;
  maxAttempts: number;
  timeoutSeconds: number;
  worker: Command;
  reviewer: Command;
  checks?: string[];
  isolate: boolean;
}

export async function loadConfig(path = "./closedloop.json"): Promise<Config> {
  let input: unknown;
  try { input = JSON.parse(await readFile(path, "utf8")); }
  catch (error) {
    throw new Error(`config: ${error instanceof Error ? error.message : String(error)}`);
  }
  const parsed = configSchema.safeParse(input);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "config"}: ${issue.message}`).join("; ");
    throw new Error(`invalid config: ${details}`);
  }
  return { ...parsed.data, repo: resolve(parsed.data.repo) };
}
