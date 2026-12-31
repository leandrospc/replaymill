import { existsSync } from "node:fs";
import { chmod, mkdir, open, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Config } from "./config.js";
import { sh } from "./sandbox.js";
import { suggest, type TrialResults } from "./report.js";

const TEMPLATES = new URL("../templates/", import.meta.url);

interface Platform {
  /** The folder of the factory. Shared templates go here. */
  dir: string;
  /** The platform's own templates, and where each one goes. */
  files: Record<string, string>;
  /** What the factory may not change, in words. platform.sh has the list that it enforces. */
  protected: string;
}

const SHARED = ["factory.sh", "sandbox.sh", "plan.md", "build.md", "review.md", "policy.md"];

/**
 * To add a platform, add an entry here and a folder in templates. Its platform.sh
 * defines what factory.sh uses, and its other files start the steps.
 */
const PLATFORMS = {
  github: {
    dir: ".github/factory",
    files: {
      "factory.yml": ".github/workflows/factory.yml",
      "platform.sh": ".github/factory/platform.sh",
      "README.md": ".github/factory/README.md",
    },
    protected: ".github or .replaymill",
  },
  gitlab: {
    dir: ".gitlab/factory",
    files: {
      "replaymill.yml": ".gitlab/replaymill.yml",
      "ci.yml": ".gitlab/factory/ci.yml",
      "start.yml": ".gitlab/factory/start.yml",
      "factory.yml": ".gitlab/factory/factory.yml",
      "platform.sh": ".gitlab/factory/platform.sh",
      "README.md": ".gitlab/factory/README.md",
    },
    protected: ".gitlab, .gitlab-ci.yml or .replaymill",
  },
} satisfies Record<string, Platform>;

export type PlatformName = keyof typeof PLATFORMS;
export const platformNames = Object.keys(PLATFORMS) as PlatformName[];

/** Guesses the platform from the address of the remote. Undefined means that a person must choose. */
export function detectPlatform(remote: string | undefined): PlatformName | undefined {
  if (!remote) return "github";
  const host = remote.match(/^(?:\w+:\/\/)?(?:[^@/]*@)?([^:/]+)/)?.[1]?.toLowerCase() ?? "";
  return platformNames.find((name) => host.split(".").includes(name));
}

/** Turns trial results into the types of work that the planner accepts. */
export function levels(trial?: TrialResults): string {
  if (!trial?.runs.length) return "## Allowed\n\n- Small, well described changes. No trial has been run yet, so nothing is proven.";
  const allowed: string[] = [];
  const refused: string[] = [];
  for (const type of [...new Set(trial.runs.map((r) => r.type))].sort()) {
    const runs = trial.runs.filter((r) => r.type === type);
    const judged = runs.filter((r) => r.status !== "error");
    const passed = judged.filter((r) => r.status === "passed").length;
    const level = suggest(runs);
    const line = `- ${type.replace(/\s+/g, " ")}: ${passed} of ${judged.length} trial runs passed. ${level}.`;
    (level.startsWith("Not ready") || !passed ? refused : allowed).push(line);
  }
  const date = trial.startedAt.slice(0, 10);
  return [
    allowed.length ? `## Allowed\n\n${allowed.join("\n")}` : "",
    refused.length ? `## Not yet\n\nRefuse these until a trial goes better:\n\n${refused.join("\n")}` : "",
    `From the trial on ${date} (${trial.agent}).`,
  ].filter(Boolean).join("\n\n");
}

/** Writes the factory into the repository and returns the paths. Never replaces a file. */
export async function writeFactory(
  repo: string, name: PlatformName, config: Config, claudeVersion: string, trial?: TrialResults,
): Promise<{ files: string[]; dir: string }> {
  const platform: Platform = PLATFORMS[name];
  const files = [
    ...SHARED.map((f) => ({ template: f, path: `${platform.dir}/${f}` })),
    ...Object.entries(platform.files).map(([f, path]) => ({ template: `${name}/${f}`, path })),
  ];
  if (config.agent.type !== "claude") throw new Error("The factory works only with Claude Code for now.");
  if (config.isolation !== "docker") {
    throw new Error("The factory runs your tests in Docker. Set isolation to docker and choose an image in .replaymill/trial.yml first.");
  }
  const taken = files.map((f) => f.path).filter((p) => existsSync(join(repo, p)));
  if (taken.length) throw new Error(`Nothing was written, because these files already exist: ${taken.join(", ")}`);

  const values: Record<string, string> = {
    model: JSON.stringify(config.agent.model ?? "claude-sonnet-5-6"),
    budget: String(config.budgetPerRunUsd),
    total: String(Math.round(config.budgetPerRunUsd * 300) / 100),
    claudeVersion,
    agentMinutes: String(config.agentTimeoutMinutes),
    protected: platform.protected,
    // GitLab's jobs also install their tools in this time.
    agentJobMinutes: String(config.agentTimeoutMinutes + 5),
    // Setup, the agent, and the time that the platform needs to prepare the job.
    buildMinutes: String(config.agentTimeoutMinutes + config.testTimeoutMinutes + 10),
    checkMinutes: String(config.testTimeoutMinutes * 2 + 10),
    testMinutes: String(config.testTimeoutMinutes),
    image: sh(config.image),
    imageName: config.image,
    setup: sh(config.setup),
    test: sh(config.test),
    env: Object.entries(config.env).map(([k, v]) => `-e ${sh(`${k}=${v}`)}`).join(" "),
    levels: levels(trial),
  };
  // Everything is filled in before the first file is written.
  const texts: { path: string; text: string }[] = [];
  for (const { template, path } of files) {
    const source = await readFile(new URL(template, TEMPLATES), "utf8");
    // GitHub's own ${{ ... }} expressions have spaces inside the braces, so they never match.
    const text = source.replace(/\{\{(\w+)\}\}/g, (_, key: string) => {
      if (!(key in values)) throw new Error(`Unknown value ${key} in ${template}`);
      return values[key]!;
    });
    texts.push({ path, text });
  }
  const written: string[] = [];
  try {
    for (const { path, text } of texts) {
      const target = join(repo, path);
      await mkdir(dirname(target), { recursive: true });
      // "wx" fails if the file exists, so that the clean-up below never removes a file of yours.
      const file = await open(target, "wx");
      written.push(target);
      await file.writeFile(text).finally(() => file.close());
      if (path.endsWith(".sh")) await chmod(target, 0o755);
    }
  } catch (e) {
    // Half a factory would stop the next try, because setup never replaces a file.
    for (const target of written) await rm(target, { force: true });
    throw new Error(`Could not write the factory, so nothing was kept: ${(e as Error).message}`);
  }
  return { files: files.map((f) => f.path), dir: platform.dir };
}
