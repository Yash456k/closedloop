import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";
import { isSafePromptTemplate } from "./runner.js";

const commandTemplate = z.string().min(1).refine(
  isSafePromptTemplate,
  "must contain {{prompt}} as an unquoted standalone token",
);

const configSchema = z.object({
  task: z.string().min(1),
  repo: z.string().min(1).default("."),
  maxAttempts: z.number().int().positive().default(3),
  timeoutSeconds: z.number().positive().default(300),
  worker: commandTemplate,
  reviewer: commandTemplate,
}).strict();

/** Validated configuration used by a closed loop run. */
export interface Config {
  task: string;
  repo: string;
  maxAttempts: number;
  timeoutSeconds: number;
  worker: string;
  reviewer: string;
}

/** Loads, validates, and resolves a JSON configuration file. */
export async function loadConfig(path = "./closedloop.json"): Promise<Config> {
  let input: unknown;
  try {
    input = JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    throw new Error(`config: ${error instanceof Error ? error.message : String(error)}`);
  }
  const parsed = configSchema.safeParse(input);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "config"}: ${issue.message}`)
      .join("; ");
    throw new Error(`invalid config: ${details}`);
  }
  return { ...parsed.data, repo: resolve(parsed.data.repo) };
}
