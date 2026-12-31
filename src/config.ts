import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "yaml";

export const DIR = ".replaymill";

export interface Config {
  /** Globs for test files. The original versions are hidden from the agent. */
  tests: string[];
  /** Files that count as neither code nor tests, such as documentation. */
  ignore: string[];
  isolation: "docker" | "local";
  image: string;
  /** Installs dependencies inside the working copy. Has network access. */
  setup: string;
  /** Must exit with 0 only when every test passes. No network access in Docker. */
  test: string;
  env: Record<string, string>;
  agent: {
    /** "claude", or "custom" to run `command` with the prompt on standard input. */
    type: "claude" | "custom";
    command?: string;
    model?: string;
  };
  /** Ask a second agent whether each change stays within the request. */
  review: boolean;
  budgetPerRunUsd: number;
  agentTimeoutMinutes: number;
  testTimeoutMinutes: number;
}

const DEFAULTS: Omit<Config, "setup" | "test"> = {
  tests: [
    "**/test/**", "**/tests/**", "**/__tests__/**", "**/spec/**",
    "**/*.test.*", "**/*.spec.*", "**/*_test.*", "**/test_*.py", "**/conftest.py",
  ],
  ignore: ["**/*.md", "**/*.rst", "**/docs/**", ".github/**", ".gitlab/**", ".gitlab-ci.yml"],
  isolation: "docker",
  image: "",
  env: {},
  agent: { type: "claude", model: "claude-sonnet-5-6" },
  review: true,
  budgetPerRunUsd: 1,
  agentTimeoutMinutes: 15,
  testTimeoutMinutes: 10,
};

interface Preset {
  file: string;
  image: string;
  setup: string;
  test: string;
}

const PRESETS: Preset[] = [
  { file: "pnpm-lock.yaml", image: "node:22", setup: "npx --yes pnpm install --frozen-lockfile", test: "npm test" },
  { file: "yarn.lock", image: "node:22", setup: "yarn install --frozen-lockfile", test: "npm test" },
  { file: "package-lock.json", image: "node:22", setup: "npm ci", test: "npm test" },
  { file: "package.json", image: "node:22", setup: "npm install", test: "npm test" },
  {
    file: "pyproject.toml", image: "python:3.12",
    setup: "python -m venv .venv && .venv/bin/pip install -q -e . pytest",
    test: ".venv/bin/python -m pytest -q",
  },
  {
    file: "go.mod", image: "golang:1",
    setup: "GOMODCACHE=$PWD/.gomodcache go mod download",
    test: "GOFLAGS=-modcacherw GOMODCACHE=$PWD/.gomodcache go test ./...",
  },
  {
    file: "Cargo.toml", image: "rust:1",
    setup: "CARGO_HOME=$PWD/.cargo-home cargo fetch",
    test: "CARGO_HOME=$PWD/.cargo-home cargo test --offline",
  },
];

export async function initConfig(repo: string): Promise<{ path: string; detected?: string }> {
  const path = join(repo, DIR, "trial.yml");
  if (existsSync(path)) throw new Error(`${path} already exists. Edit it, or delete it to start again.`);
  const preset = PRESETS.find((p) => existsSync(join(repo, p.file)));
  const q = JSON.stringify;
  const text = `# How Replaymill runs this repository's tests and the agent.
# Check "setup" and "test" before you start: they are guesses.

# Runs once in every working copy, with network access.
# Install dependencies inside the working copy, not system-wide.
setup: ${q(preset?.setup ?? "")}

# Must exit with 0 only when every test passes. Runs without network access.
test: ${q(preset?.test ?? "")}

# "docker" keeps the project's code away from your computer.
# "local" runs it directly on your computer. Use it only for code you trust.
isolation: docker
image: ${q(preset?.image ?? "")}

# Extra environment variables for setup and tests. Do not put secrets here.
env: {}

# The original versions of these files are hidden from the agent and used for scoring.
tests:
${DEFAULTS.tests.map((t) => `  - ${q(t)}`).join("\n")}

# Files that count as neither code nor tests.
ignore:
${DEFAULTS.ignore.map((t) => `  - ${q(t)}`).join("\n")}

agent:
  type: claude
  model: ${DEFAULTS.agent.model}

# Ask a second agent whether each change stays within the request. Costs extra.
review: true

# The agent, and the reviewer, each stop at about this amount in US dollars.
budgetPerRunUsd: ${DEFAULTS.budgetPerRunUsd}
agentTimeoutMinutes: ${DEFAULTS.agentTimeoutMinutes}
testTimeoutMinutes: ${DEFAULTS.testTimeoutMinutes}
`;
  await mkdir(join(repo, DIR), { recursive: true });
  await writeFile(path, text);
  const ignorePath = join(repo, DIR, ".gitignore");
  if (!existsSync(ignorePath)) await writeFile(ignorePath, "results/\n");
  return { path, detected: preset?.file };
}

/** Reads a YAML file. An error names the file, because the parser only knows the line. */
export async function readYaml(path: string): Promise<unknown> {
  const text = await readFile(path, "utf8");
  try {
    return parse(text);
  } catch (e) {
    throw new Error(`${path} is not valid YAML. ${(e as Error).message.trim()}`);
  }
}

export async function loadConfig(repo: string): Promise<Config> {
  const path = join(repo, DIR, "trial.yml");
  if (!existsSync(path)) throw new Error(`No ${DIR}/trial.yml here. Run "replaymill trial init" first.`);
  const raw = (await readYaml(path) ?? {}) as Partial<Config>;
  if (typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${path} must contain settings, such as "test: npm test".`);
  const known = new Set([...Object.keys(DEFAULTS), "setup", "test"]);
  const unknown = Object.keys(raw).filter((k) => !known.has(k));
  if (unknown.length) throw new Error(`Unknown setting in ${path}: ${unknown.join(", ")}`);
  const c: Config = {
    ...DEFAULTS, setup: "", test: "", ...raw,
    env: raw.env ?? {},
    agent: { ...DEFAULTS.agent, ...raw.agent },
  };
  const fail = (m: string): never => {
    throw new Error(`${path}: ${m}`);
  };
  if (!c.test || typeof c.test !== "string") fail('"test" needs the command that runs your tests.');
  if (typeof c.setup !== "string") fail('"setup" must be a command.');
  if (c.isolation !== "docker" && c.isolation !== "local") fail('"isolation" must be docker or local.');
  if (c.isolation === "docker" && !c.image) fail('"image" needs a Docker image.');
  if (c.agent.type !== "claude" && c.agent.type !== "custom") fail('"agent.type" must be claude or custom.');
  if (c.agent.type === "custom" && !c.agent.command) fail('"agent.command" is needed for a custom agent.');
  if (typeof c.review !== "boolean") fail('"review" must be true or false.');
  for (const k of ["budgetPerRunUsd", "agentTimeoutMinutes", "testTimeoutMinutes"] as const) {
    if (typeof c[k] !== "number" || !(c[k] > 0)) fail(`"${k}" must be a number above 0.`);
  }
  for (const k of ["tests", "ignore"] as const) {
    if (!Array.isArray(c[k]) || c[k].some((x) => typeof x !== "string")) fail(`"${k}" must be a list of patterns.`);
  }
  for (const [k, v] of Object.entries(c.env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) fail(`"${k}" is not a valid environment variable name.`);
    c.env[k] = String(v);
  }
  return c;
}

/** Turns a glob into a matcher. Supports **, * and ?. */
export function globs(patterns: string[]): (path: string) => boolean {
  const res = patterns.map((p) => {
    let re = "";
    for (let i = 0; i < p.length; i++) {
      if (p.startsWith("**/", i)) { re += "(?:.*/)?"; i += 2; }
      else if (p.startsWith("**", i)) { re += ".*"; i += 1; }
      else if (p[i] === "*") re += "[^/]*";
      else if (p[i] === "?") re += "[^/]";
      else re += p[i]!.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
    return new RegExp(`^${re}$`);
  });
  return (path) => res.some((r) => r.test(path));
}
