import { createHash, randomUUID } from "node:crypto";
import {
  chmod, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { commandRunner, isSafePromptCommand, type Command, type Runner, type RunResult } from "./runner.js";
import { sh } from "./sh.js";

/** A reusable command-backed agent declaration. */
export interface AgentDef {
  readonly name: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly context?: string;
}

/** The result of one composable block execution. */
export interface BlockResult {
  readonly ok: boolean;
  readonly feedback?: string;
  /** Stable measured identity for compatibility limit-cycle detection. */
  readonly failureKey?: string;
  readonly terminal?: "max" | "limitCycle";
}

/** A composable unit in an agent workflow. */
export interface Block {
  readonly kind: string;
  readonly name?: string;
  execute(ctx: RunContext): Promise<BlockResult>;
}

/** One completed agent invocation and its protected step directories. */
export interface StepResult {
  readonly index: number;
  readonly attempt: number;
  readonly agent: string;
  readonly role?: "worker" | "reviewer";
  readonly inDir: string;
  readonly outDir: string;
  readonly prompt: string;
  readonly result: RunResult;
}

/** One completed loop iteration. */
export interface IterationResult {
  readonly attempt: number;
  readonly passed: boolean;
  readonly feedback?: string;
  readonly fingerprint?: string;
  readonly repeat: number;
  readonly body: BlockResult;
}

/** An event emitted by the library runtime. */
export interface BlockEvent {
  type: string;
  attempt?: number;
  [key: string]: unknown;
}

/** The mutable state owned by one workflow execution. */
export interface RunContext {
  readonly task: string;
  readonly worktree: string;
  readonly runId: string;
  readonly runDir: string;
  readonly timeoutMs: number;
  readonly feedback: string[];
  readonly steps: StepResult[];
  readonly iterations: IterationResult[];
  stepIndex: number;
  currentAttempt: number;
  currentStep?: { index: number; inDir: string; outDir: string };
  conditionInstructions?: string;
  previousOut?: string;
  attemptDiff?: string;
  detectLimitCycle: boolean;
  emitLegacyEvents: boolean;
  resolveRunner(agent: AgentDef): Runner;
  event?(event: BlockEvent): Promise<void>;
}

/** The measurement-only view available to loop conditions. */
export interface StateView {
  readonly worktree: string;
  readFile(path: string): Promise<string | null>;
  exists(path: string): Promise<boolean>;
  runCommand(cmd: Command): Promise<{ exitCode: number | null; output: string }>;
  stepOut(stepIndex: number, path: string): Promise<string | null>;
}

/** A loop condition that cannot access agent command results. */
export type Condition = ((view: StateView) => Promise<boolean>) & {
  failureFeedback?: (view: StateView) => Promise<string | undefined>;
  instructions?: string;
};

/** Options for one agent invocation block. */
export interface RunBlockOptions {
  prompt?: (ctx: RunContext) => string;
  inputs?: Readonly<Record<string, string>>;
  /** Used by the compatibility CLI to preserve v0.1.0 event names. */
  role?: "worker" | "reviewer";
}

/** Options for constructing a bounded loop block. */
export interface LoopBlockOptions {
  body: Block;
  until: Condition;
  max: number;
}

/** Options for creating a library RunContext. */
export interface ExecuteOptions {
  task: string;
  worktree?: string;
  runId?: string;
  runDir?: string;
  timeoutMs?: number;
  runner?: (agent: AgentDef) => Runner;
  event?: (event: BlockEvent) => Promise<void>;
}

/** The complete result of executing a workflow block. */
export interface ExecutionResult extends BlockResult {
  readonly runId: string;
  readonly runDir: string;
  readonly steps: readonly StepResult[];
  readonly iterations: readonly IterationResult[];
}

function contained(root: string, value: string): string {
  if (!value || value.includes("\0") || isAbsolute(value)) throw new Error(`path must be relative: ${value}`);
  const target = resolve(root, value);
  const rel = relative(root, target);
  if (rel === ".." || rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`)) {
    throw new Error(`path escapes its container: ${value}`);
  }
  return target;
}

async function secureDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  await chmod(path, 0o700);
}

async function secureTree(path: string): Promise<void> {
  await secureDirectory(path);
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const target = join(path, entry.name);
    if (entry.isDirectory()) await secureTree(target);
    else if (entry.isFile()) await chmod(target, 0o600);
    else throw new Error(`step output contains unsupported entry: ${entry.name}`);
  }
}

async function copyTree(source: string, destination: string): Promise<void> {
  await secureDirectory(destination);
  const entries = await readdir(source);
  for (const entry of entries) {
    const from = join(source, entry), to = join(destination, entry);
    const info = await lstat(from);
    if (info.isDirectory()) await copyTree(from, to);
    else if (info.isFile()) { await copyFile(from, to); await chmod(to, 0o600); }
    else throw new Error(`step input contains unsupported entry: ${entry}`);
  }
}

async function safeFile(root: string, path: string): Promise<string | null> {
  const target = contained(root, path);
  try {
    const actualRoot = await realpath(root), actual = await realpath(target);
    contained(actualRoot, relative(actualRoot, actual));
    if (!(await stat(actual)).isFile()) return null;
    return actual;
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return null;
    throw error;
  }
}

async function safeRead(root: string, path: string): Promise<string | null> {
  const actual = await safeFile(root, path);
  return actual === null ? null : readFile(actual, "utf8");
}

async function emit(ctx: RunContext, event: BlockEvent): Promise<void> {
  await ctx.event?.({ ...event, ...(ctx.currentAttempt > 0 ? { attempt: ctx.currentAttempt } : {}) });
}

function block(
  kind: string,
  name: string,
  perform: (ctx: RunContext) => Promise<BlockResult>,
): Block {
  return {
    kind, name,
    async execute(ctx) {
      const stepIndex = ctx.stepIndex + 1;
      await emit(ctx, { type: "block_started", kind, name, stepIndex });
      try {
        const result = await perform(ctx);
        await emit(ctx, { type: "block_finished", kind, name, stepIndex, ok: result.ok });
        return result;
      } catch (error) {
        await emit(ctx, { type: "block_finished", kind, name, stepIndex, ok: false });
        throw error;
      }
    },
  };
}

/** Declares one reusable command-backed agent. */
export function agent(name: string, options: Omit<AgentDef, "name">): AgentDef {
  if (!name.trim()) throw new Error("agent name must not be blank");
  const command = { command: options.command, args: [...options.args] };
  if (!command.command.trim()) throw new Error(`agent ${name} command must not be blank`);
  if (!isSafePromptCommand(command)) {
    throw new Error(`agent ${name} args must contain {{prompt}} exactly once as a whole array element`);
  }
  return Object.freeze({ name, ...command, ...(options.context === undefined ? {} : { context: options.context }) });
}

function invocationAgent(definition: AgentDef, outDir: string): AgentDef {
  if (basename(definition.command) !== "codex" || definition.args[0] !== "exec") return definition;
  const args = [...definition.args];
  const hasSandbox = args.some((value) => value === "--sandbox" || value === "-s"
    || value.startsWith("--sandbox=") || value.startsWith("-s="));
  args.splice(1, 0, ...(!hasSandbox ? ["--sandbox", "workspace-write"] : []),
    "--add-dir", outDir);
  return Object.freeze({ ...definition, args: Object.freeze(args) });
}

async function explicitInput(runDir: string, source: string, currentStep: number): Promise<string> {
  const match = /^steps\/([1-9]\d*)\/out\/(.+)$/.exec(source);
  if (!match || Number(match[1]) >= currentStep) throw new Error(`input source must be a prior step output: ${source}`);
  const root = join(runDir, "steps", match[1]!, "out");
  const from = contained(root, match[2]!);
  const [actualRoot, actual] = await Promise.all([realpath(root), realpath(from)]);
  contained(actualRoot, relative(actualRoot, actual));
  if (!(await lstat(from)).isFile() || !(await stat(actual)).isFile()) throw new Error(`input source is not a regular file: ${source}`);
  return from;
}

function promptFor(ctx: RunContext, definition: AgentDef, options: RunBlockOptions): string {
  const step = ctx.currentStep!;
  const base = options.prompt?.(ctx) ?? `Task:\n${ctx.task}`;
  return [
    base,
    `Agent: ${definition.name}`,
    definition.context,
    "CLOSEDLOOP STEP CONTRACT",
    `Read step inputs from: ${step.inDir}`,
    `Write step results to: ${step.outDir}`,
    "Use the shared working tree for repository changes. Do not treat stdout as workflow completion authority.",
    ctx.conditionInstructions,
    ctx.feedback.length ? `Accumulated feedback:\n${ctx.feedback.join("\n\n")}` : "",
  ].filter(Boolean).join("\n\n");
}

/** Creates one agent invocation block. */
export function run(definition: AgentDef, options: RunBlockOptions = {}): Block {
  return block("run", definition.name, async (ctx) => {
    const index = ++ctx.stepIndex;
    const stepRoot = join(ctx.runDir, "steps", String(index));
    const inDir = join(stepRoot, "in"), outDir = join(stepRoot, "out");
    await secureDirectory(stepRoot); await secureDirectory(inDir); await secureDirectory(outDir);
    if (options.inputs) {
      for (const [destination, source] of Object.entries(options.inputs)) {
        const from = await explicitInput(ctx.runDir, source, index), to = contained(inDir, destination);
        await secureDirectory(resolve(to, ".."));
        await copyFile(from, to); await chmod(to, 0o600);
      }
    } else if (ctx.previousOut) await copyTree(ctx.previousOut, inDir);
    const staging = await mkdtemp(join(tmpdir(), "closedloop-step-"));
    await chmod(staging, 0o700);
    const agentIn = join(staging, "in"), agentOut = join(staging, "out");
    await secureDirectory(agentIn); await secureDirectory(agentOut); await copyTree(inDir, agentIn);
    ctx.currentStep = { index, inDir: agentIn, outDir: agentOut };
    let prompt: string, result: RunResult;
    try {
      prompt = promptFor(ctx, definition, options);
      if (options.role) await emit(ctx, { type: `${options.role}_started` });
      result = await ctx.resolveRunner(invocationAgent(definition, agentOut)).run(prompt, ctx.worktree, ctx.timeoutMs);
    }
    catch (error) { await rm(staging, { recursive: true, force: true }); throw error; }
    let artifactFailure: string | undefined;
    try { await secureTree(agentOut); await copyTree(agentOut, outDir); await secureTree(outDir); }
    catch (error) {
      artifactFailure = `${definition.name} produced invalid step output: ${error instanceof Error ? error.message : String(error)}`;
      await rm(outDir, { recursive: true, force: true }); await secureDirectory(outDir);
    }
    await rm(staging, { recursive: true, force: true });
    ctx.currentStep = { index, inDir, outDir };
    const step: StepResult = {
      index, attempt: ctx.currentAttempt, agent: definition.name, role: options.role,
      inDir, outDir, prompt, result,
    };
    ctx.steps.push(step); ctx.previousOut = outDir;
    if (options.role) await emit(ctx, { type: `${options.role}_exited`, result });
    if (artifactFailure) return { ok: false, feedback: artifactFailure };
    if (result.timedOut) return { ok: false, feedback: `${definition.name} timed out` };
    if (result.exitCode !== 0) return {
      ok: false,
      feedback: result.exitCode === null ? `${definition.name} crashed` : `${definition.name} exited with code ${result.exitCode}`,
    };
    return { ok: true };
  });
}

/** Creates an ordered block that stops at its first failing child. */
export function seq(blocks: readonly Block[]): Block {
  return block("seq", "seq", async (ctx) => {
    for (const child of blocks) {
      const result = await child.execute(ctx);
      if (!result.ok) return result;
    }
    return { ok: true };
  });
}

function fingerprint(value: string): string {
  return createHash("sha256").update(value.trim().replace(/\s+/g, " ").toLowerCase()).digest("hex");
}

/** Creates a bounded block that repeats its body until measured state passes. */
export function loop(options: LoopBlockOptions): Block {
  if (!Number.isInteger(options.max) || options.max < 1) throw new Error("loop max must be a positive integer");
  return block("loop", "loop", async (ctx) => {
    const priorAttempt = ctx.currentAttempt;
    const repeats = new Map<string, number>();
    for (let attempt = 1; attempt <= options.max; attempt += 1) {
      ctx.currentAttempt = attempt; ctx.attemptDiff = undefined;
      if (ctx.emitLegacyEvents) await emit(ctx, { type: "attempt_started" });
      const priorInstructions = ctx.conditionInstructions;
      ctx.conditionInstructions = options.until.instructions;
      let body: BlockResult;
      try { body = await options.body.execute(ctx); }
      finally { ctx.conditionInstructions = priorInstructions; }
      const view = stateView(ctx);
      const passed = body.ok ? await options.until(view) : false;
      const failure = body.feedback
        ?? await options.until.failureFeedback?.(view) ?? "condition was not satisfied";
      const feedback = passed ? undefined : failure;
      const key = passed ? undefined : fingerprint(body.failureKey ?? failure);
      const repeat = key ? (repeats.get(key) ?? 0) + 1 : 0;
      if (key) repeats.set(key, repeat);
      const iteration = { attempt, passed, feedback, fingerprint: key, repeat, body };
      ctx.iterations.push(iteration);
      if (ctx.emitLegacyEvents) {
        const verdict = passed ? { kind: "pass" } : { kind: "fail", feedback };
        await emit(ctx, { type: "verdict", verdict, repeat, ...(key ? { fingerprint: key } : {}) });
        await emit(ctx, { type: "attempt_finished", outcome: passed ? "pass" : "fail", diff: ctx.attemptDiff ?? "" });
      }
      if (passed) { ctx.currentAttempt = priorAttempt; return { ok: true }; }
      if (ctx.detectLimitCycle && repeat >= 3) {
        ctx.currentAttempt = priorAttempt;
        return { ok: false, feedback, terminal: "limitCycle" };
      }
      ctx.feedback.push(failure);
    }
    ctx.currentAttempt = priorAttempt;
    return { ok: false, feedback: ctx.feedback.at(-1), terminal: "max" };
  });
}

/** Creates the measurement-only condition view for a RunContext. */
export function stateView(ctx: RunContext): StateView {
  return Object.freeze({
    worktree: ctx.worktree,
    readFile: (path: string) => safeRead(ctx.worktree, path),
    async exists(path: string) {
      try { return (await safeFile(ctx.worktree, path)) !== null; }
      catch { return false; }
    },
    async runCommand(command: Command) {
      const result = await sh(command.command, command.args, ctx.worktree, ctx.timeoutMs);
      return { exitCode: result.exitCode, output: [result.stdout, result.stderr].filter(Boolean).join("\n") };
    },
    stepOut(stepIndex: number, path: string) {
      const index = stepIndex === -1 ? ctx.stepIndex : stepIndex;
      return safeRead(join(ctx.runDir, "steps", String(index), "out"), path);
    },
  });
}

/** Creates a mutable RunContext for advanced embedding and tests. */
export async function createRunContext(options: ExecuteOptions): Promise<RunContext> {
  const worktree = resolve(options.worktree ?? process.cwd());
  const runId = options.runId ?? `${Date.now().toString(36)}-${process.pid}-${randomUUID().slice(0, 8)}`;
  let runDir = options.runDir;
  if (!runDir) {
    const git = await sh("git", ["rev-parse", "--git-common-dir"], worktree, 30_000);
    if (git.exitCode !== 0 || !git.stdout.trim()) throw new Error("could not locate git metadata for workflow run");
    const common = isAbsolute(git.stdout.trim()) ? git.stdout.trim() : resolve(worktree, git.stdout.trim());
    runDir = join(common, "closedloop", "runs", runId);
  }
  await secureDirectory(runDir);
  const stepsDir = join(runDir, "steps");
  await secureDirectory(stepsDir);
  const existingSteps = (await readdir(stepsDir))
    .map((value) => Number(value)).filter((value) => Number.isInteger(value) && value > 0);
  const stepIndex = existingSteps.length ? Math.max(...existingSteps) : 0;
  return {
    task: options.task, worktree, runId, runDir, timeoutMs: options.timeoutMs ?? 300_000,
    feedback: [], steps: [], iterations: [], stepIndex, currentAttempt: 0,
    ...(stepIndex ? { previousOut: join(stepsDir, String(stepIndex), "out") } : {}),
    detectLimitCycle: false, emitLegacyEvents: false,
    resolveRunner: options.runner ?? ((definition) => commandRunner(definition.name, {
      command: definition.command, args: [...definition.args],
    })),
    event: options.event,
  };
}

/** Executes a complete block workflow with a fresh lifecycle container. */
export async function execute(workflow: Block, options: ExecuteOptions): Promise<ExecutionResult> {
  const ctx = await createRunContext(options);
  const result = await workflow.execute(ctx);
  return { ...result, runId: ctx.runId, runDir: ctx.runDir, steps: ctx.steps, iterations: ctx.iterations };
}
