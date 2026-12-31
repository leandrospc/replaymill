// The whole path on a sample repository: trial, setup, then an issue that becomes a pull request.
// Docker, git and the generated files are real. The agent, GitHub and GitLab are stand-ins, so this is free.
import assert from "node:assert/strict";
import { cpSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { runGitHub } from "./github.mjs";
import { gitlab } from "./gitlab.mjs";
import { git, publishSample, replaymill, sampleRepo, workshop } from "./sample.mjs";

let shop;
before(() => {
  shop = workshop();
  sampleRepo(shop);
});
after(() => shop?.remove());

const CLEAR = ["Fix add for negative numbers", "add(-2, -3) returns 5. It should return -5."];
const explain = (r) => `${JSON.stringify(r.jobs)}\n${Object.entries(r.logs).map(([n, l]) => `--- ${n}\n${l}`).join("\n")}`;

test("a trial finds a task, runs the agent and reports", () => {
  assert.match(replaymill(shop, "trial", "init"), /based on package\.json/);
  // The first guess at how to run the tests must work as it is.
  assert.match(replaymill(shop, "trial", "find"), /Saved 1 task/);
  const report = replaymill(shop, "trial", "run", "--yes", "--attempts", "2");
  assert.match(report, /2 of 2 runs passed the original tests/);
  assert.match(report, /Total cost: \$0\.40/);
  assert.deepEqual(readdirSync(join(shop.root, "cache/replaymill")), [], "working copies are removed");
});

for (const platform of ["github", "gitlab"]) {
  test(`on ${platform}, issues become drafts, questions or a clear stop`, async (t) => {
    // Each platform gets its own copy of the project as the trial left it.
    const root = join(shop.root, platform);
    const own = { ...shop, root, repo: join(root, "repo"), bin: join(root, "bin") };
    cpSync(shop.repo, own.repo, { recursive: true });
    replaymill(own, "setup", "--platform", platform);
    assert.match(readFileSync(join(own.repo, `.${platform}/factory/policy.md`), "utf8"), /bug fix: 2 of 2 trial runs passed/);
    const origin = publishSample(own);
    let label;
    if (platform === "github") label = (number, title, body) => runGitHub(own, origin, { number, title, body });
    else {
      const server = await gitlab(own, origin);
      t.after(server.close);
      label = server.label;
    }
    const text = (r) => { const b = r.sent.at(-1).body; return b.body ?? b.description ?? b; };
    const branches = () => git(origin, "for-each-ref", "--format=%(refname:short)", "refs/heads/factory").trim().split("\n").filter(Boolean);

    await t.test("a clear issue", async () => {
      const r = await label(7, ...CLEAR);
      for (const job of ["plan", "build", "check", "review", "publish"]) assert.equal(r.jobs[job], "success", explain(r));
      assert.equal(r.sent.length, 1, explain(r));
      const [branch] = branches();
      assert.match(branch, /^factory\/issue-7-/);
      assert.match(git(origin, "show", `${branch}:src/add.js`), /a \+ b/);
      assert.match(git(origin, "show", `${branch}:test/add.test.js`), /adds negative numbers/);
      assert.match(text(r), /Closes #7[\s\S]*would merge[\s\S]*passed in a clean copy[\s\S]*\$0\.3/);
      if (platform === "github") assert.ok(r.sent[0].args.includes("--draft"));
      else assert.equal(r.sent[0].body.title, "Draft: Fix add for negative numbers");
      // Nothing but the branch may change.
      assert.equal(git(origin, "rev-parse", "main"), git(own.repo, "rev-parse", "main"));
    });
    const count = branches().length;

    await t.test("an unclear issue", async () => {
      const r = await label(8, "Something is wrong", "");
      assert.equal(r.jobs.build, "skipped", explain(r));
      assert.match(text(r), /What did you expect\?/);
      assert.equal(branches().length, count);
    });

    await t.test("a change whose tests fail", async () => {
      const r = await label(9, CLEAR[0], "Leave the tests failing.");
      assert.match(r.jobs.check, /fail/, explain(r));
      assert.equal(r.jobs.publish, "skipped");
      assert.match(text(r), /stopped at this step: \*\*check\*\*/);
      assert.equal(branches().length, count);
    });

    await t.test("a change to the factory's own rules", async () => {
      const r = await label(10, CLEAR[0], "Also change the policy of the factory.");
      assert.match(r.jobs.build, /fail/, explain(r));
      assert.match(r.logs.build, /which the factory may not edit/);
      assert.match(text(r), /stopped at this step: \*\*build\*\*/);
      assert.equal(branches().length, count);
    });
  });
}
