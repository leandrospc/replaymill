import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { parse, parseAllDocuments } from "yaml";
import { detectPlatform } from "../dist/setup.js";

const CLI = resolve("dist/cli.js");
const linux = { skip: process.platform !== "linux" && "needs Linux" };
let root, repo, bin, server, port;

const put = (path, text, mode) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text, { mode });
};
const read = (...p) => readFileSync(join(root, ...p), "utf8");
const git = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { cwd: repo, encoding: "utf8" });
const setup = (...args) => spawnSync(process.execPath, [CLI, "setup", ...args], { cwd: repo, encoding: "utf8", env: { ...process.env, PATH: bin + delimiter + process.env.PATH } });

// A stand-in for GitLab. It answers from answers.json and records each request.
const SERVER = `
const fs = require("node:fs");
const seen = {};
require("node:http").createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d)).on("end", () => {
    const key = req.method + " " + req.url.replace("/api/v4/projects/5", "");
    fs.appendFileSync("requests.jsonl", JSON.stringify({ key, token: req.headers["private-token"], body }) + "\\n");
    let answer = JSON.parse(fs.readFileSync("answers.json", "utf8"))[key];
    // A list under "first" gives the status of the first answers, before the real one.
    seen[key] = (seen[key] ?? 0) + 1;
    const early = answer?.first?.[seen[key] - 1];
    if (answer?.first) answer = early ? { message: answer.message ?? "Bad gateway" } : answer.then;
    res.statusCode = early ?? (answer === undefined ? 404 : 200);
    res.end(JSON.stringify(answer ?? { message: "404 Not found" }));
  });
}).listen(0, "127.0.0.1", function () { console.log(this.address().port); });
`;

before(async () => {
  root = mkdtempSync(join(tmpdir(), "replaymill-gitlab-"));
  bin = join(root, "bin");
  put(join(bin, "docker"), `#!/usr/bin/env bash
settings=()
while [ $# -gt 3 ]; do
  case "$1" in --mount) dir=\${2#*source=}; dir=\${dir%%,*}; shift ;; -e) settings+=("$2"); shift ;; esac
  shift
done
cd "$dir" && exec env -i PATH="$PATH" "\${settings[@]}" "$@"
`, 0o755);
  put(join(bin, "sleep"), `#!/bin/sh\necho "$1" >> "${root}/waits"\n`, 0o755);
  put(join(bin, "claude"), `#!/usr/bin/env bash
[ "$1" != --version ] || { echo "2.1.284 (Claude Code)"; exit; }
cat > "${root}/prompt"; env > "${root}/env"
eval "$AGENT"
`, 0o755);
  server = spawn(process.execPath, ["-e", SERVER], { cwd: root, stdio: ["ignore", "pipe", "inherit"] });
  port = String(await new Promise((done) => server.stdout.once("data", done))).trim();
});
after(() => { server.kill(); rmSync(root, { recursive: true, force: true }); });

const ISSUE = { iid: 7, title: "Fix add $(touch pwned)", description: "It subtracts, @someone.", state: "opened", confidential: false, labels: ["factory"] };
const event = (id, user, action = "add", name = "factory") => ({ id, action, user: { id: user }, label: { name } });
const answers = (more = {}) => put(join(root, "answers.json"), JSON.stringify({
  "GET /issues/7": ISSUE,
  "GET /issues/7/resource_label_events?per_page=100&page=1": [event(1, 9), event(2, 8, "add", "other"), event(3, 3)],
  "GET /members/all/3": { state: "active", access_level: 30 },
  "GET /members/all/9": { state: "active", access_level: 10 },
  "GET /pipelines/99/jobs?scope[]=failed&per_page=100": [{ name: "check" }],
  "POST /pipeline": { web_url: "https://gitlab.example/p/100" },
  "POST /issues/7/notes": {},
  "POST /merge_requests": { web_url: "https://gitlab.example/mr/1" },
  ...more,
}));

beforeEach(() => {
  for (const d of ["repo", "origin.git"]) rmSync(join(root, d), { recursive: true, force: true });
  rmSync(join(root, "requests.jsonl"), { force: true });
  repo = join(root, "repo");
  mkdirSync(repo);
  git("init", "-q", "-b", "main");
  put(join(repo, "src/add.mjs"), "export const add = (a, b) => a - b;\n");
  put(join(repo, "tests/run.mjs"), "import { add } from '../src/add.mjs';\nif (add(2, 2) !== 4) process.exit(1);\n");
  put(join(repo, ".replaymill/trial.yml"), "image: test-image\nsetup: \"echo installed > dep\"\ntest: node tests/run.mjs\n");
  answers();
});

const install = () => {
  const r = setup("--platform", "gitlab");
  assert.equal(r.status, 0, r.stderr);
  git("add", "."); git("commit", "-qm", "Start");
  execFileSync("git", ["init", "-q", "--bare", join(root, "origin.git")]);
  execFileSync("git", ["-C", join(root, "origin.git"), "config", "receive.advertisePushOptions", "true"]);
};
const AGENT_JOBS = ["plan", "build", "review"];

/** Runs one step as its GitLab job would: a clean checkout, and only the files and variables that the job gets. */
const step = (name, env = {}) => {
  for (const d of ["work", "private", "run-tests"]) rmSync(join(repo, ".factory-temp", d), { recursive: true, force: true });
  git("checkout", "-q", "-f", "main");
  const url = `http://127.0.0.1:${port}/o/r`;
  const r = spawnSync("bash", [".gitlab/factory/factory.sh", name], {
    cwd: repo, encoding: "utf8",
    env: {
      PATH: bin + delimiter + process.env.PATH, HOME: root, CI_PROJECT_DIR: repo, CI_PROJECT_ID: "5", CI_PROJECT_URL: url,
      CI_API_V4_URL: `http://127.0.0.1:${port}/api/v4`, CI_SERVER_HOST: "gitlab.example", CI_DEFAULT_BRANCH: "main", CI_COMMIT_BRANCH: "main",
      CI_COMMIT_REF_NAME: "main", CI_PIPELINE_ID: "99", CI_JOB_ID: "1", CI_PIPELINE_URL: "https://gitlab.example/p/99", CI_JOB_TOKEN: "job-secret",
      FACTORY_ISSUE: "7", FACTORY_MODEL: "m", FACTORY_BUDGET_USD: "1", FACTORY_AGENT_MINUTES: "15",
      GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `url.${join(root, "origin.git")}.insteadOf`, GIT_CONFIG_VALUE_0: `http://oauth2@127.0.0.1:${port}/o/r.git`,
      ...(AGENT_JOBS.includes(name) ? { ANTHROPIC_API_KEY: "sk-test" } : name === "check" ? {} : { FACTORY_GITLAB_TOKEN: "write-secret" }),
      ...env,
    },
  });
  return { ...r, all: r.stdout + r.stderr };
};
const ok = (r) => assert.equal(r.status, 0, r.all);
const requests = () => (existsSync(join(root, "requests.jsonl")) ? read("requests.jsonl").trim().split("\n").map((l) => JSON.parse(l)) : []);
const sent = (key) => JSON.parse(requests().filter((r) => r.key === key).at(-1).body);
const answer = (value) => `cat <<'J'\n${JSON.stringify({ is_error: false, total_cost_usd: 0.25, result: "ok", structured_output: value })}\nJ`;
const PLAN = answer({ ready: true, reason: "Clear.", questions: [], plan: "Change src/add.mjs. Ask @lead.\n/merge\n  /label ~x" });
const FIX = `echo 'export const add = (a, b) => a + b;' > src/add.mjs; ${answer()}`;
const REVIEW = answer({ withinRequest: true, wouldMerge: true, notes: "Checked the sign.\r\n/approve" });

test("the platform comes from the remote, and an unknown one needs a choice", () => {
  for (const [remote, name] of [
    ["", "github"], ["git@github.com:o/gitlab.git", "github"], ["https://gitlab.com/o/github.git", "gitlab"],
    ["ssh://git@gitlab.example.org:22/o/r", "gitlab"], ["https://me@dev.azure.com/o/p/_git/gitlab", undefined], ["git@bitbucket.org:o/r.git", undefined],
  ]) assert.equal(detectPlatform(remote), name, remote);
  git("remote", "add", "origin", "https://dev.azure.com/o/p/_git/r");
  assert.match(setup().stderr, /--platform github or --platform gitlab/);
  assert.equal(setup("--platform", "svn").status, 2);
  git("remote", "set-url", "origin", "git@gitlab.com:o/r.git");
  const r = setup();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /\.gitlab\/factory\/README\.md/);
  assert.ok(!existsSync(join(repo, ".github")));
  assert.equal(setup().status, 1);
});

test("each GitLab job gets one credential at most, and its files come from earlier jobs", () => {
  install();
  const file = (name) => readFileSync(join(repo, ".gitlab", name), "utf8");
  for (const f of readdirSync(join(repo, ".gitlab/factory"))) assert.doesNotMatch(file(`factory/${f}`), /\{\{\w+\}\}/, f);
  const [head, body] = parseAllDocuments(file("replaymill.yml")).map((d) => d.toJS());
  for (const choice of head.spec.inputs.run.options) assert.ok(existsSync(join(repo, body.include[0].local.replace("$[[ inputs.run ]]", choice))), choice);
  assert.equal(head.spec.inputs.run.default, "ci");
  const tags = [{ tag: "!reference", collection: "seq", resolve: (seq) => seq }];
  const w = parse(file("factory/factory.yml"), { customTags: tags });
  const jobs = Object.entries(w).filter(([, j]) => j.stage);
  assert.deepEqual(jobs.map(([, j]) => j.stage), w.stages);
  const kind = Object.fromEntries(jobs.map(([n, j]) => [n, [j.extends].flat()[0]]));
  assert.deepEqual(kind, { issue: ".repository", plan: ".agent", build: ".agent", check: ".job", review: ".agent", publish: ".repository", report: ".repository" });
  assert.notEqual(w[".agent"].environment.name, w[".repository"].environment.name);
  assert.equal(w[".job"].environment, undefined);
  for (const [name, j] of jobs) for (const d of j.dependencies ?? []) assert.ok(w[d].artifacts.paths[0].endsWith(`/factory/${d}`), `${name} needs ${d}`);
});

test("a job that can see the wrong credential stops", linux, () => {
  install();
  assert.match(step("plan", { FACTORY_GITLAB_TOKEN: "x" }).all, /ERROR: This job can see FACTORY_GITLAB_TOKEN/);
  assert.match(step("check", { ANTHROPIC_API_KEY: "x" }).all, /ERROR: This job can see/);
  assert.match(step("publish", { CLAUDE_CODE_OAUTH_TOKEN: "x" }).all, /ERROR: This job can see the Claude credential/);
  assert.match(step("start", { FACTORY_GITLAB_TOKEN: "" }).all, /ERROR: Add the variable FACTORY_GITLAB_TOKEN/);
});

test("only an event that adds the label starts the factory", linux, () => {
  install();
  const factory = [{ title: "bug" }, { title: "factory" }];
  const send = (changes, more = {}) => {
    put(join(root, "payload.json"), JSON.stringify({ object_kind: "issue", object_attributes: { iid: 7, state: "opened", ...more }, labels: factory, changes, inputs: { run: "start" } }));
    const r = step("start", { TRIGGER_PAYLOAD: join(root, "payload.json"), FACTORY_ISSUE: "" });
    ok(r);
    return r.all;
  };
  assert.match(send({ title: { previous: "a", current: "b" } }), /nothing to do/);
  assert.match(send({ labels: { previous: factory, current: factory } }), /nothing to do/);
  assert.match(send({ labels: { previous: factory, current: [] } }), /nothing to do/);
  assert.match(send({ labels: { previous: [], current: factory } }, { state: "closed" }), /nothing to do/);
  assert.match(send({ labels: { previous: [], current: factory } }, { iid: "7/../8" }), /nothing to do/);
  assert.deepEqual(requests(), []);
  assert.match(send({ labels: { previous: [{ title: "bug" }], current: factory } }), /Started the factory for issue #7/);
  assert.deepEqual(sent("POST /pipeline"), { ref: "main", inputs: { run: "factory", issue: "7" } });
  assert.equal(requests()[0].token, "write-secret");
});

test("the factory works only on open, public issues that a developer labeled", linux, () => {
  install();
  ok(step("issue"));
  for (const [more, message] of [
    [{ "GET /issues/7": { ...ISSUE, state: "closed" } }, /is closed/],
    [{ "GET /issues/7": { ...ISSUE, confidential: true } }, /is confidential/],
    [{ "GET /issues/7": { ...ISSUE, labels: [] } }, /does not have the label/],
    [{ "GET /issues/7/resource_label_events?per_page=100&page=1": [event(1, 3), event(2, 9)] }, /at least the Developer role/],
    [{ "GET /issues/7/resource_label_events?per_page=100&page=1": [event(1, 404)] }, /at least the Developer role/],
    [{ "GET /issues/7/resource_label_events?per_page=100&page=1": [] }, /at least the Developer role/],
    [{ "GET /members/all/3": { state: "blocked", access_level: 50 } }, /at least the Developer role/],
    // The newest event decides, also when there are many.
    [{ "GET /issues/7/resource_label_events?per_page=100&page=1": Array.from({ length: 100 }, (_, i) => event(i, 3)), "GET /issues/7/resource_label_events?per_page=100&page=2": [event(200, 9)] }, /at least the Developer role/],
  ]) {
    answers(more);
    const r = step("issue");
    assert.equal(r.status, 1, String(message));
    assert.match(r.all, message);
  }
  assert.match(step("issue", { FACTORY_ISSUE: "7/../8" }).all, /Enter the number/);
  assert.match(step("issue", { CI_COMMIT_BRANCH: "other" }).all, /only on the default branch/);
});

test("an issue becomes a draft merge request", linux, () => {
  install();
  ok(step("issue"));
  ok(step("plan", { AGENT: PLAN }));
  assert.match(read("prompt"), /<request>\nFix add \$\(touch pwned\)\n\nIt subtracts/);
  assert.doesNotMatch(read("env"), /job-secret|write-secret/);
  ok(step("build", { AGENT: FIX }));
  const patch = readFileSync(join(repo, ".factory-temp/factory/build/change.patch"), "utf8");
  assert.match(patch, /a \+ b/);
  assert.doesNotMatch(patch, /dep|factory-temp/);
  ok(step("check"));
  ok(step("review", { AGENT: REVIEW }));
  const r = step("publish");
  ok(r);
  assert.doesNotMatch(r.all, /write-secret/);
  assert.equal(git("--git-dir", join(root, "origin.git"), "show", "--name-only", "--format=%s", "factory/issue-7-99-1").trim(), "Fix add $(touch pwned)\n\nsrc/add.mjs");
  const mr = sent("POST /merge_requests");
  assert.equal(mr.title, "Draft: Fix add $(touch pwned)");
  assert.deepEqual([mr.source_branch, mr.target_branch], ["factory/issue-7-99-1", "main"]);
  assert.match(mr.description, /^Closes #7[\s\S]*would merge\. Checked the sign[\s\S]*\$0\.75/);
  // Agent text must not notify anyone, or give GitLab a command.
  assert.doesNotMatch(mr.description, /@lead|^\s*\//m);
  assert.ok(!existsSync(join(repo, "pwned")));
});

test("questions and failures go to the issue", linux, () => {
  install();
  ok(step("issue"));
  const plan = step("plan", { AGENT: answer({ ready: false, reason: "Too vague.", questions: ["How often?\n/close"], plan: "" }) });
  assert.equal(plan.status, 1);
  assert.match(plan.all, /The questions are on the issue/);
  ok(step("report"));
  assert.match(sent("POST /issues/7/notes").body, /Too vague\.\n\n- How often\?\n\\\/close[\s\S]*\$0\.25/);
  ok(step("plan", { AGENT: PLAN }));
  ok(step("build", { AGENT: `echo 'export const add = () => 5;' > src/add.mjs; ${answer()}` }));
  assert.match(step("check").all, /ERROR: The tests failed/);
  assert.match(step("build", { AGENT: `echo x > .gitlab-ci.yml; ${answer()}` }).all, /ERROR: The change touches \.gitlab, \.gitlab-ci\.yml/);
  ok(step("report"));
  assert.match(sent("POST /issues/7/notes").body, /stopped at this step: \*\*check\*\*\. No merge request/);
});

test("GitLab gets a second chance, but never a second pipeline", linux, () => {
  install();
  const count = (key) => requests().filter((r) => r.key === key).length;
  // The stand-in counts requests from its start, so this test uses paths of its own.
  answers({ "GET /issues/70": { first: [502], then: { ...ISSUE, iid: 70 } }, "GET /issues/70/resource_label_events?per_page=100&page=1": [event(1, 3)] });
  ok(step("issue", { FACTORY_ISSUE: "70" }));
  assert.equal(count("GET /issues/70"), 2);
  const issue = JSON.parse(readFileSync(join(repo, ".factory-temp/factory/issue/issue.json"), "utf8"));
  assert.equal(issue.iid, 70);

  put(join(root, "payload.json"), JSON.stringify({ object_kind: "issue", object_attributes: { iid: 7, state: "opened" }, changes: { labels: { previous: [], current: [{ title: "factory" }] } } }));
  answers({ "POST /pipeline": { first: Array(50).fill(502) } });
  assert.match(step("start", { TRIGGER_PAYLOAD: join(root, "payload.json"), FACTORY_ISSUE: "" }).all, /ERROR: Could not start the factory/);
  assert.equal(count("POST /pipeline"), 1);

  ok(step("plan", { AGENT: PLAN })); ok(step("build", { AGENT: FIX })); ok(step("review", { AGENT: REVIEW }));
  answers({ "POST /merge_requests": { first: Array(50).fill(409), message: ["Another open merge request already exists for this source branch: !1"] } });
  ok(step("publish"));
  assert.equal(count("POST /merge_requests"), 1);
});
