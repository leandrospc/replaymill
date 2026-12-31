import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { runAgent, reviewChange, type Review } from "./agent.js";
import { globs, type Config } from "./config.js";
import { git, Snapshots, type FileChange } from "./git.js";
import { failures, Sandbox, tail } from "./sandbox.js";
import type { Size, Task } from "./tasks.js";
import { remove, workspace } from "./workspace.js";

export interface RunResult {
  task: string;
  type: string;
  size: Size;
  attempt: number;
  /** "error" means that the run could not be judged, so it says nothing about the agent. */
  status: "passed" | "failed" | "error";
  detail?: string;
  costUsd?: number;
  /** At least one try reported no cost, so costUsd is too low. */
  costUnknown?: boolean;
  /** What counts against the spending limit: each try's cost, or the budget for one run if unknown. */
  charge: number;
  minutes: number;
  turns?: number;
  review?: Review;
  reviewProblem?: string;
  /** Code files that the agent changed and the original change did not. */
  extraFiles: string[];
  agentLines: number;
  originalLines: number;
}

async function trees(repo: string, commit: string) {
  const parse = async (rev: string) => (await git(["rev-parse", "--verify", `${rev}^{tree}`], { cwd: repo })).trim();
  return { before: await parse(`${commit}^`), after: await parse(commit) };
}

async function testTree(config: Config, snaps: Snapshots, tree: string, dir: string) {
  await snaps.checkout(tree, dir);
  const box = new Sandbox(config, dir);
  await box.setup();
  return box.test();
}

/** A fair task needs tests that fail on the old code and pass on the new code. */
export async function verifyTask(repo: string, config: Config, commit: string): Promise<{ ok: boolean; reason?: string }> {
  const dir = await workspace();
  try {
    const snaps = await Snapshots.create(repo, dir);
    const { before, after } = await trees(repo, commit);
    const fixed = await testTree(config, snaps, after, join(dir, "after"));
    if (fixed.code !== 0) return { ok: false, reason: `tests fail even with the original change: ${tail(fixed, 3)}` };
    const mixed = await snaps.overlay(before, after, globs(config.tests));
    const old = await testTree(config, snaps, mixed, join(dir, "before"));
    if (old.timedOut) return { ok: false, reason: "tests on the old code hit the time limit" };
    if (old.code === 0) return { ok: false, reason: "tests already pass without the change" };
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: (e as Error).message };
  } finally {
    await remove(dir);
  }
}

/** The waits before the second and third try after a temporary error. */
const RETRY_WAITS = [30_000, 120_000];

export interface Retry {
  /** Says whether there is room for another try after one that used this much. */
  allow(charge: number): boolean;
  wait?(ms: number): Promise<unknown>;
}

export async function runTask(
  repo: string, config: Config, task: Task, attempt: number, outDir: string, retry: Retry = { allow: () => true },
): Promise<RunResult> {
  let dir: string | undefined;
  const started = Date.now();
  const result: RunResult = {
    task: task.id, type: task.type, size: task.size, attempt,
    status: "error", charge: 0, minutes: 0, extraFiles: [], agentLines: 0, originalLines: 0,
  };
  /** The agent or the reviewer has started, so money may be spent. */
  let paidPart = false;
  const withRetries = async <T extends { costUsd?: number; retryable?: boolean; notRun?: boolean }>(once: () => Promise<T>) => {
    for (let tries = 0; ; tries++) {
      const r = await once().catch((e: unknown) => {
        // Nothing is spent until the agent starts. After that the cost is unknown, so count the whole budget.
        if (paidPart) {
          result.charge += config.budgetPerRunUsd;
          result.costUnknown = true;
        }
        throw e;
      });
      if (r.notRun) return r;
      const charge = r.costUsd ?? config.budgetPerRunUsd;
      result.charge += charge;
      if (r.costUsd === undefined) result.costUnknown = true;
      else result.costUsd = (result.costUsd ?? 0) + r.costUsd;
      const ms = RETRY_WAITS[tries];
      if (!r.retryable || ms === undefined || !retry.allow(charge)) return r;
      await (retry.wait ?? sleep)(ms);
    }
  };
  const save = (name: string, text: string) => writeFile(join(outDir, `${task.id}-${attempt}.${name}`), text);
  const isTest = globs(config.tests);
  const isIgnored = globs(config.ignore);
  const codeOnly = (files: FileChange[]) => files.filter((f) => !isTest(f.path) && !isIgnored(f.path));
  const lines = (files: FileChange[]) => files.reduce((n, f) => n + f.lines, 0);
  /** Runs the agent in a clean copy, so that no try sees what an earlier one left. */
  const tryAgent = async () => {
    paidPart = false;
    if (dir) await remove(dir);
    dir = await workspace();
    const snaps = await Snapshots.create(repo, dir);
    const { before, after } = await trees(repo, task.commit);
    const work = join(dir, "work");
    await snaps.checkout(before, work);
    const box = new Sandbox(config, work);
    await box.setup();
    await snaps.ignoreUntracked(work);
    const base = await snaps.capture(work);
    const script = join(dir, "run-tests");
    await box.writeTestScript(script);

    const agentStarted = Date.now();
    paidPart = true;
    const agent = await runAgent(config, task.request, work, script);
    await box.stop();
    result.minutes += (Date.now() - agentStarted) / 60_000;
    result.turns = agent.turns;
    await save("agent.txt", agent.raw);
    return { ...agent, dir, snaps, before, after, work, base };
  };
  try {
    const agent = await withRetries(tryAgent);
    const { snaps, before, after, work, base } = agent;

    const done = await snaps.capture(work);
    const diff = await snaps.diff(base, done);
    await save("diff", diff);
    const changed = codeOnly(await snaps.numstat(base, done));
    const original = codeOnly(await snaps.numstat(before, after));
    result.agentLines = lines(changed);
    result.originalLines = lines(original);
    const originalPaths = new Set(original.map((f) => f.path));
    result.extraFiles = changed.map((f) => f.path).filter((p) => !originalPaths.has(p));

    if (!diff.trim()) {
      // No work and a problem usually means a sign-in or setup fault, not a failed task.
      result.status = agent.ok ? "failed" : "error";
      result.detail = agent.problem ?? "the agent changed nothing";
      return result;
    }

    // Score in a clean copy, so that nothing the agent left behind can affect the result.
    const scored = await snaps.overlay(done, after, isTest);
    const test = await testTree(config, snaps, scored, join(agent.dir, "score"));
    await save("tests.txt", tail(test, 2000));
    result.status = test.code === 0 ? "passed" : "failed";
    if (test.timedOut) result.detail = "tests hit the time limit";
    else if (test.code !== 0) result.detail = failures(test);
    if (agent.problem) result.detail = [agent.problem, result.detail].filter(Boolean).join("; ");

    if (result.status === "passed" && config.review && config.agent.type === "claude") {
      const r = await withRetries(() => reviewChange(config, task.request, diff, agent.dir));
      result.review = r.review;
      result.reviewProblem = r.problem;
    }
    return result;
  } catch (e) {
    result.status = "error";
    result.detail = (e as Error).message;
    return result;
  } finally {
    if (!result.minutes) result.minutes = (Date.now() - started) / 60_000;
    if (dir) await remove(dir);
  }
}
