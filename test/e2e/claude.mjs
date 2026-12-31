#!/usr/bin/env node
// A stand-in for Claude Code. It refuses options that Replaymill should not use, and plays the
// planner, the builder or the reviewer, depending on the tools it gets. It costs nothing.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

if (process.argv[2] === "--version") {
  console.log("2.1.284 (Claude Code)");
  process.exit();
}

const text = { type: "string" };
// Strict: an option that is not listed here stops the run, as it would with the real program.
const { values: o } = parseArgs({ options: {
  print: { type: "boolean", short: "p" }, "output-format": text, "setting-sources": text, "strict-mcp-config": { type: "boolean" },
  "no-session-persistence": { type: "boolean" }, "max-budget-usd": text, model: text, tools: text,
  allowedTools: text, "permission-mode": text, "json-schema": text,
} });
const prompt = readFileSync(0, "utf8");

const reply = (more) => {
  console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, num_turns: 3, total_cost_usd: 0.1, result: "Done.", ...more }));
  process.exit(more.is_error ? 1 : 0);
};
if (!o.print || o["output-format"] !== "json" || o["setting-sources"] !== "" || !(Number(o["max-budget-usd"]) > 0)) {
  reply({ is_error: true, result: "The mocked agent was started without its limits." });
}
if (existsSync(".git")) reply({ is_error: true, result: "The mocked agent can see the git history." });

const structured = (value) => {
  const { required } = JSON.parse(o["json-schema"]);
  for (const key of required) if (!(key in value)) throw new Error(`The answer needs ${key}`);
  reply({ structured_output: value });
};

if (o.tools === "Read,Glob,Grep") {
  if (/something is wrong/i.test(prompt)) structured({ ready: false, reason: "The request does not say what is wrong.", questions: ["What did you expect?"], plan: "" });
  structured({ ready: true, reason: "Clear.", questions: [], plan: "Change src/add.js and add a test." });
}

if (o.tools === "") {
  const change = prompt.slice(prompt.indexOf("<change>"));
  structured({ withinRequest: true, wouldMerge: /\+.*a \+ b/.test(change), notes: "Read the change." });
}

// The builder. It may run one command, and must run it as given.
const script = /^Bash\((\S+)\)$/.exec(o.allowedTools)[1];
if (!prompt.includes(`use exactly this command: ${script}`)) reply({ is_error: true, result: "The prompt names another test command." });
const runTests = () => spawnSync(script, { encoding: "utf8" });
if (runTests().status !== 0) reply({ is_error: true, result: "The tests do not pass before the change." });
const wrong = /leave the tests failing/i.test(prompt);
writeFileSync("src/add.js", `module.exports = (a, b) => ${wrong ? "a * b + 1" : "a + b"};\n`);
writeFileSync("test/add.test.js", readFileSync("test/add.test.js", "utf8") + "test('adds negative numbers', () => assert.equal(add(-2, -3), -5));\n");
const after = runTests();
if (!wrong && after.status !== 0) reply({ is_error: true, result: `The tests fail: ${after.stdout}${after.stderr}` });
if (/change the policy/i.test(prompt)) execFileSync("sh", ["-c", "for d in .github .gitlab; do [ ! -d $d ] || echo x >> $d/factory/policy.md; done"]);
reply({});
