import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

const CLI = resolve("dist/cli.js");
let root, repo, env;

const put = (path, text, mode) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text, { mode });
};
const git = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { cwd: repo });
const cli = (...args) => {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd: repo, env, encoding: "utf8" });
  return { ...r, all: r.stdout + r.stderr };
};
const config = (more = "", setup = "") => put(join(repo, ".replaymill/trial.yml"), `isolation: local
setup: "${setup}"
test: "node tests/run.mjs"
budgetPerRunUsd: 0.5
review: false
${more}`);
/** The script of the mocked agent. It runs in the working copy, and $n is the number of the call. */
const agent = (script) => put(join(root, "bin/claude"), `#!/bin/sh
[ "$1" = --version ] && exit 0
cat > /dev/null; echo x >> "${root}/calls"; n=$(wc -l < "${root}/calls")
${script}
`, 0o755);
const FIX = `echo 'export const add = (a, b) => a + b;' > src/add.mjs; echo '{"subtype":"success","total_cost_usd":0.2}'`;
const ERROR = `echo '{"is_error":true,"result":"Please run /login","total_cost_usd":0.1}'; exit 1`;
const calls = () => (existsSync(join(root, "calls")) ? readFileSync(join(root, "calls"), "utf8").trim().split("\n").length : 0);
const resultsDir = () => join(repo, ".replaymill/results");
const results = () => JSON.parse(readFileSync(join(resultsDir(), readdirSync(resultsDir()).sort().at(-1), "results.json"), "utf8"));
const copies = () => (existsSync(join(root, "cache/replaymill")) ? readdirSync(join(root, "cache/replaymill")) : []);
const RUN = ["trial", "run", "--yes", "--parallel", "1"];

/** Starts a trial of 3 runs, whose second one hangs, and stops it there with `signal`. */
const stopped = async (signal) => {
  agent(`if [ $n = 2 ]; then exec sleep 60; fi; ${FIX}`);
  const child = spawn(process.execPath, [CLI, ...RUN, "--attempts", "3"], { cwd: repo, env, stdio: ["ignore", "ignore", "pipe"] });
  let err = "";
  child.stderr.on("data", (d) => (err += d));
  const closed = new Promise((done) => child.on("exit", (code) => done(code)));
  for (let i = 0; calls() < 2; i++) {
    if (i > 200) throw new Error("The second run did not start");
    await sleep(50);
  }
  child.kill(signal);
  const code = await closed;
  return { code, err };
};

before(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "replaymill-recovery-")));
  repo = join(root, "repo");
  mkdirSync(repo);
  env = { ...process.env, XDG_CACHE_HOME: join(root, "cache"), PATH: join(root, "bin") + delimiter + process.env.PATH };
  git("init", "-q", "-b", "main");
  put(join(repo, "src/add.mjs"), "export const add = (a, b) => a - b;\n");
  put(join(repo, "tests/run.mjs"), "import '../src/add.mjs';\n");
  git("add", "."); git("commit", "-qm", "Start");
  put(join(repo, "src/add.mjs"), "export const add = (a, b) => a + b;\n");
  put(join(repo, "tests/run.mjs"), "import { add } from '../src/add.mjs';\nif (add(2, 2) !== 4) process.exit(1);\n");
  git("add", "."); git("commit", "-qm", "Fix add (#2)");
  config();
  agent(FIX);
  const r = cli("trial", "find");
  assert.equal(r.status, 0, r.all);
});
after(() => rmSync(root, { recursive: true, force: true }));
beforeEach(() => {
  for (const d of [resultsDir(), join(root, "calls"), join(root, "cache")]) rmSync(d, { recursive: true, force: true });
  config();
});

test("Ctrl+C keeps finished runs, removes the working copies, and --resume does only the rest", async () => {
  const { code, err } = await stopped("SIGINT");
  assert.equal(code, 130);
  assert.match(err, /trial run --resume/);
  assert.deepEqual(copies(), []);
  assert.deepEqual(results().runs.map((r) => r.attempt), [1]);
  assert.match(cli("trial", "report").stdout, /2 run\(s\) have not finished/);
  const r = cli(...RUN, "--resume");
  assert.equal(r.status, 0, r.all);
  assert.match(r.stdout, /2 of 3 run\(s\) left/);
  assert.match(r.stdout, /3 of 3 runs passed/);
  assert.equal(calls(), 4, "the finished run is not paid for again");
  assert.equal(readdirSync(resultsDir()).length, 1);
  assert.match(cli(...RUN, "--resume").stderr, /has finished/);
});

test("after a kill, the next command removes what was left, but nothing of a running process", async () => {
  await stopped("SIGKILL");
  const [left] = copies();
  assert.ok(left, "a killed process cannot clean up");
  const [, host, pid] = left.split("-");
  const alive = left.replace(`-${pid}-`, `-${process.pid}-`);
  const elsewhere = left.replace(host, "00000000");
  for (const d of [alive, elsewhere]) mkdirSync(join(root, "cache/replaymill", d));
  const r = cli(...RUN, "--resume");
  assert.match(r.stdout, /Removed 1 working copy/);
  assert.deepEqual(copies().sort(), [alive, elsewhere].sort());
  assert.equal(results().runs.length, 3, r.all);
});

test("--resume tries runs with errors again, and adds up what they cost", () => {
  agent(ERROR);
  assert.match(cli(...RUN, "--attempts", "2").stdout, /To do the 2 run\(s\) that have no result/);
  agent(FIX);
  const r = cli(...RUN, "--resume");
  assert.equal(r.status, 0, r.all);
  const { runs } = results();
  assert.deepEqual(runs.map((x) => [x.attempt, x.status, Math.round(x.costUsd * 100)]), [[1, "passed", 30], [2, "passed", 30]]);
});

test("--resume needs a trial that it can go on with", () => {
  assert.match(cli(...RUN, "--resume").stderr, /no trial to go on with/);
  assert.equal(cli(...RUN, "--resume", "--attempts", "2").status, 2);
  agent(ERROR);
  cli(...RUN);
  config("agent: { model: other }");
  assert.match(cli(...RUN, "--resume").stderr, /now says Claude Code, other/);
});

test("a trial that saved nothing does not hide the one before it", () => {
  agent(FIX);
  cli(...RUN);
  mkdirSync(join(resultsDir(), "9999-empty"));
  assert.match(cli("trial", "report").stdout, /1 of 1 runs passed/);
  put(join(resultsDir(), "9999-half/results.json"), '{"runs": [');
  const r = cli("trial", "report");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /9999-half\/results\.json is damaged/);
});

test("a run that fails before the agent starts costs nothing", () => {
  config("", "echo no network >&2; exit 1");
  cli(...RUN);
  const [run] = results().runs;
  assert.deepEqual([run.status, run.charge, run.costUnknown, calls()], ["error", 0, undefined, 0]);
  assert.match(run.detail, /Setup failed: no network/);
});

test("read-only folders, such as those of Go modules, are removed too", () => {
  config("", "mkdir -p deps/a && touch deps/a/b && chmod -R a-w deps");
  agent(FIX);
  cli(...RUN);
  assert.equal(results().runs[0].status, "passed");
  assert.deepEqual(copies(), []);
});

test("errors name the file or program at fault", () => {
  put(join(repo, ".replaymill/trial.yml"), "test: [\n");
  assert.match(cli("trial", "find").stderr, /trial\.yml is not valid YAML\. .*line/s);
  config();
  const task = join(repo, ".replaymill/tasks/pr-2.yml");
  const text = readFileSync(task, "utf8");
  put(task, "request: 'a\n");
  assert.match(cli(...RUN).stderr, /pr-2\.yml is not valid YAML/);
  put(task, text);
  const r = spawnSync(process.execPath, [CLI, "trial", "find"], { cwd: repo, encoding: "utf8", env: { PATH: "/nowhere" } });
  assert.match(r.stderr, /Could not run git: it is not installed/);
});

test("when setup cannot write every file, it keeps none, so that the next try works", () => {
  put(join(repo, ".replaymill/trial.yml"), "image: x\ntest: x\n");
  // A file where the factory needs a folder.
  put(join(repo, ".github/workflows"), "");
  const r = cli("setup");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /nothing was kept/);
  assert.deepEqual(readdirSync(join(repo, ".github/factory")), []);
  rmSync(join(repo, ".github/workflows"));
  assert.equal(cli("setup").status, 0);
});
