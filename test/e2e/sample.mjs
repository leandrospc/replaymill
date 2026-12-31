// The sample repository, and the programs that stand in for paid or remote ones.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";

const CLI = resolve("dist/cli.js");
const MOCK = resolve("test/e2e/claude.mjs");

export const put = (path, text, mode) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, { mode });
};

/** Runs git without the settings of the person who runs the tests. */
export const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], {
  cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }, stdio: ["ignore", "pipe", "pipe"],
});

/** A folder for one test. `bin` holds what every machine has, and `agentBin` holds the mocked agent. */
export function workshop() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "replaymill-e2e-")));
  const agentBin = join(root, "agent-bin");
  put(join(agentBin, "claude"), `#!/bin/sh\nexec "${process.execPath}" "${MOCK}" "$@"\n`, 0o755);
  return { root, repo: join(root, "repo"), bin: join(root, "bin"), agentBin, remove: () => rmSync(root, { recursive: true, force: true }) };
}

/** A small Node.js project with one past change that makes a fair task. */
export function sampleRepo({ repo }) {
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  const commit = (message) => { git(repo, "add", "-A"); git(repo, "commit", "-q", "-m", message); };
  const head = "const test = require('node:test');\nconst assert = require('node:assert');\nconst add = require('../src/add.js');\n";
  put(join(repo, "package.json"), JSON.stringify({ name: "sample", version: "1.0.0", private: true, scripts: { test: "node --test" } }, null, 2) + "\n");
  put(join(repo, ".gitignore"), "node_modules/\n");
  put(join(repo, "src/add.js"), "module.exports = (a, b) => Math.abs(a) + Math.abs(b);\n");
  put(join(repo, "test/add.test.js"), `${head}test('adds', () => assert.equal(add(2, 3), 5));\n`);
  commit("Add a calculator");
  put(join(repo, "src/add.js"), "module.exports = (a, b) => a + b;\n");
  put(join(repo, "test/add.test.js"), `${head}test('adds', () => assert.equal(add(2, 3), 5));\ntest('keeps the sign', () => assert.equal(add(-1, -1), -2));\n`);
  commit("Fix add for negative numbers (#1)");
  // The factory gets the same bug again, so that it has something to do.
  put(join(repo, "src/add.js"), "module.exports = (a, b) => Math.abs(a) + Math.abs(b);\n");
  put(join(repo, "test/add.test.js"), `${head}test('adds', () => assert.equal(add(2, 3), 5));\n`);
  commit("Undo the fix");
}

/** Runs Replaymill as a person would, with real Docker and the mocked agent. */
export function replaymill({ root, repo, agentBin }, ...args) {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    cwd: repo, encoding: "utf8", env: { ...process.env, PATH: agentBin + delimiter + process.env.PATH, XDG_CACHE_HOME: join(root, "cache") },
  });
  if (r.status !== 0) throw new Error(`replaymill ${args.join(" ")} failed:\n${r.stdout}${r.stderr}`);
  return r.stdout;
}

/** Commits the factory and makes the repository that the jobs check out. */
export function publishSample({ root, repo }) {
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "Set up the factory");
  const origin = join(root, "origin.git");
  git(root, "clone", "-q", "--bare", repo, origin);
  git(origin, "config", "receive.advertisePushOptions", "true");
  return origin;
}
