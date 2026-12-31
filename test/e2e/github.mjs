// Runs the generated GitHub Actions workflow on this computer, job by job. It covers only what the
// factory uses, and stops at anything it does not know, so that a new feature is not skipped unnoticed.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { parse } from "yaml";
import { git, put } from "./sample.mjs";

/** Evaluates the small part of GitHub's expression language that the workflow uses. */
function evaluate(expression, context, status = {}) {
  const tokens = expression.match(/'[^']*'|\|\||&&|==|!=|!|[(),]|[\w.*-]+/g) ?? [];
  if (tokens.join("") !== expression.replace(/\s+/g, "")) throw new Error(`Cannot read the expression: ${expression}`);
  const value = () => {
    const t = tokens.shift();
    if (t === "!") return !value();
    if (t === "(") { const v = or(); tokens.shift(); return v; }
    if (t.startsWith("'")) return t.slice(1, -1);
    if (tokens[0] === "(") {
      tokens.shift();
      const args = [];
      while (tokens[0] !== ")") { args.push(or()); if (tokens[0] === ",") tokens.shift(); }
      tokens.shift();
      if (t === "contains") return args[0].includes(args[1]);
      if (t === "toJSON") return JSON.stringify(args[0]);
      if (t in status) return status[t];
      throw new Error(`Unknown function: ${t}`);
    }
    // "needs.*.result" is the list of all results.
    const get = (o, [k, ...rest]) => (k === undefined ? o : k === "*" ? Object.values(o).map((v) => get(v, rest)) : get(o?.[k], rest));
    return get(context, t.split(".")) ?? "";
  };
  const compare = () => {
    const a = value();
    if (tokens[0] !== "==" && tokens[0] !== "!=") return a;
    return (tokens.shift() === "==") === (a === value());
  };
  const and = () => { let a = compare(); while (tokens[0] === "&&") { tokens.shift(); const b = compare(); a = a && b; } return a; };
  const or = () => { let a = and(); while (tokens[0] === "||") { tokens.shift(); const b = and(); a = a || b; } return a; };
  return or();
}

const fill = (text, context) => String(text).replace(/\$\{\{(.*?)\}\}/g, (_, e) => evaluate(e.trim(), context));

/** Programs on GitHub's machines. Installing Claude Code gives the job the mocked agent. */
function machine({ root, bin, agentBin }) {
  put(join(bin, "npm"), `#!/bin/sh
case "$*" in "install -g @anthropic-ai/claude-code@2.1.284") cp "${agentBin}/claude" "$JOB_BIN/claude" ;; *) echo "Unexpected: npm $*" >&2; exit 1 ;; esac
`, 0o755);
  // The token names the permissions of the job, so that a missing one fails here as it would on GitHub.
  put(join(bin, "gh"), `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const command = args.slice(0, 2).join(" ");
const needs = { "pr create": "pull-requests:write", "issue comment": "issues:write" }[command];
if (!needs) { console.error("Unexpected: gh " + args.join(" ")); process.exit(1); }
if (!(process.env.GH_TOKEN ?? "").split(" ").includes(needs)) { console.error("The token may not do this: " + command); process.exit(1); }
const body = fs.readFileSync(args[args.indexOf("--body-file") + 1], "utf8");
fs.appendFileSync(${JSON.stringify(join(root, "gh.jsonl"))}, JSON.stringify({ command, args, body }) + "\\n");
`, 0o755);
}

/** Labels an issue and runs the workflow. Returns the result of each job, and what reached GitHub. */
export function runGitHub(shop, origin, issue) {
  const { root, repo, bin } = shop;
  machine(shop);
  const run = join(root, `run-${issue.number}`);
  const event = { action: "labeled", label: { name: "factory" }, issue, repository: { default_branch: "main" } };
  put(join(run, "event.json"), JSON.stringify(event));
  writeFileSync(join(root, "gh.jsonl"), "");
  const workflow = parse(readFileSync(join(repo, ".github/workflows/factory.yml"), "utf8"));
  if (workflow.on.issues.types.join() !== "labeled") throw new Error("The workflow does not start from a label.");
  const secrets = { ANTHROPIC_API_KEY: "sk-mocked", CLAUDE_CODE_OAUTH_TOKEN: "" };

  const results = {};
  const logs = {};
  for (const [name, job] of Object.entries(workflow.jobs)) {
    const known = ["if", "needs", "runs-on", "timeout-minutes", "permissions", "outputs", "steps"];
    for (const key of Object.keys(job)) if (!known.includes(key)) throw new Error(`${name}: cannot run "${key}"`);
    const direct = [job.needs ?? []].flat();
    for (const n of direct) if (!results[n]) throw new Error(`${name} needs ${n}, which comes later in the file`);
    // failure() also looks at the jobs before the ones in "needs".
    const before = new Set(direct);
    for (const n of before) for (const m of [workflow.jobs[n].needs ?? []].flat()) before.add(m);
    const all = [...before].map((n) => results[n].result);
    const status = {
      success: direct.every((n) => results[n].result === "success"), failure: all.includes("failure"),
      cancelled: all.includes("cancelled"), always: true,
    };
    const needs = Object.fromEntries(direct.map((n) => [n, results[n]]));
    const token = Object.entries(job.permissions ?? workflow.permissions).map((p) => p.join(":")).join(" ");
    const context = { github: { event, token }, needs, secrets, steps: {}, runner: { temp: join(run, name, "temp") } };
    const condition = job.if === undefined ? true : evaluate(job.if, context, status);
    // Without one of these functions, GitHub adds success() to the condition.
    const start = /\b(success|failure|cancelled|always)\(/.test(job.if ?? "") ? condition : condition && status.success;
    if (!start) {
      results[name] = { result: "skipped", outputs: {} };
      continue;
    }

    const temp = context.runner.temp;
    const jobBin = join(run, name, "bin");
    const checkout = join(run, name, "checkout");
    for (const d of [temp, jobBin]) mkdirSync(d, { recursive: true });
    let result = "success";
    logs[name] = "";
    for (const [i, step] of job.steps.entries()) {
      const input = Object.fromEntries(Object.entries(step.with ?? {}).map(([k, v]) => [k, fill(v, context)]));
      const action = step.uses?.split("@")[0];
      const artifacts = join(run, "artifacts");
      if (action === "actions/checkout") {
        git(root, "clone", "-q", "--depth", "1", `file://${origin}`, checkout);
        const mayPush = input["persist-credentials"] !== "false" && token.split(" ").includes("contents:write");
        if (!mayPush) git(checkout, "remote", "set-url", "--push", "origin", "/no-permission-to-push");
      } else if (action === "actions/upload-artifact") {
        if (!existsSync(input.path)) throw new Error(`${name}: nothing to upload at ${input.path}`);
        cpSync(input.path, join(artifacts, input.name), { recursive: true });
      } else if (action === "actions/download-artifact") {
        cpSync(join(artifacts, input.name ?? ""), input.path, { recursive: true });
      } else if (step.run) {
        const output = join(run, name, `output-${i}`);
        writeFileSync(output, "");
        const env = Object.fromEntries(Object.entries({ ...workflow.env, ...step.env }).map(([k, v]) => [k, fill(v, context)]));
        const r = spawnSync("bash", ["-e", "-c", step.run], {
          cwd: checkout, encoding: "utf8", timeout: job["timeout-minutes"] * 60_000,
          env: {
            // Only what the job would have. In particular, nothing from the computer that runs the tests.
            PATH: [jobBin, bin, process.env.PATH].join(delimiter), HOME: join(run, name), JOB_BIN: jobBin, RUNNER_TEMP: temp,
            GITHUB_EVENT_PATH: join(run, "event.json"), GITHUB_OUTPUT: output, GITHUB_SERVER_URL: "https://github.com",
            GITHUB_REPOSITORY: "o/sample", GITHUB_RUN_ID: String(1000 + issue.number), GITHUB_RUN_ATTEMPT: "1", ...env,
          },
        });
        logs[name] += r.stdout + r.stderr;
        if (step.id) {
          const outputs = Object.fromEntries(readFileSync(output, "utf8").split("\n").filter(Boolean).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
          context.steps[step.id] = { outputs };
        }
        if (r.status !== 0) { result = r.error?.code === "ETIMEDOUT" ? "cancelled" : "failure"; break; }
      } else throw new Error(`${name}: cannot run ${JSON.stringify(step)}`);
    }
    const outputs = Object.fromEntries(Object.entries(job.outputs ?? {}).map(([k, v]) => [k, fill(v, context)]));
    results[name] = { result, outputs };
  }
  const sent = readFileSync(join(root, "gh.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  return { jobs: Object.fromEntries(Object.entries(results).map(([n, r]) => [n, r.result])), logs, sent };
}
