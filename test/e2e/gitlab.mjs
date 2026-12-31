// Runs the generated GitLab pipelines on this computer, job by job, against a stand-in for GitLab's API.
// It covers only what the factory uses. It does not prove that the real GitLab accepts the files.
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { delimiter, join } from "node:path";
import { parse, parseAllDocuments } from "yaml";
import { git, put } from "./sample.mjs";

const TOKEN = "gitlab-write-token";
const DEVELOPER = 3;

const isMap = (v) => v && typeof v === "object" && !Array.isArray(v);
const merge = (a, b) => Object.fromEntries([...new Set([...Object.keys(a), ...Object.keys(b)])].map((k) =>
  [k, isMap(a[k]) && isMap(b[k]) ? merge(a[k], b[k]) : k in b ? b[k] : a[k]]));

/** Reads a pipeline, with "extends" and "!reference" filled in as GitLab does. */
function readPipeline(path) {
  const customTags = [{ tag: "!reference", collection: "seq", resolve: (seq) => ({ reference: seq.toJSON() }) }];
  const file = parse(readFileSync(path, "utf8"), { customTags });
  const extend = (job) => {
    const { extends: parents = [], ...own } = job;
    return merge([parents].flat().map((p) => extend(file[p])).reduce(merge, {}), own);
  };
  const lines = (list = []) => [list].flat().flatMap((l) => (l.reference ? lines(l.reference.reduce((o, k) => o[k], file)) : [l]));
  const jobs = Object.entries(file).filter(([n, j]) => !n.startsWith(".") && isMap(j) && j.script).map(([name, raw]) => {
    const job = extend(raw);
    return { ...job, name, commands: [...lines(job.before_script), ...lines(job.script)] };
  });
  return { jobs, stages: file.stages ?? ["test"], variables: file.variables ?? {} };
}

export async function gitlab(shop, origin) {
  const { root, repo, bin, agentBin } = shop;
  put(join(bin, "apt-get"), "#!/bin/sh\n", 0o755);
  put(join(bin, "npm"), `#!/bin/sh
case "$*" in "install -g @anthropic-ai/claude-code@2.1.284") cp "${agentBin}/claude" "$JOB_BIN/claude" ;; *) echo "Unexpected: npm $*" >&2; exit 1 ;; esac
`, 0o755);

  let issue;
  let failed = [];
  let sent = [];
  const answer = (method, path, body) => {
    const n = issue?.iid;
    switch (`${method} ${path}`) {
      case `GET /issues/${n}`: return issue;
      case `GET /issues/${n}/resource_label_events?per_page=100&page=1`: return [{ id: 1, action: "add", user: { id: DEVELOPER }, label: { name: "factory" } }];
      case `GET /members/all/${DEVELOPER}`: return { state: "active", access_level: 30 };
      case "GET /pipelines/50/jobs?scope[]=failed&per_page=100": return failed.map((name) => ({ name }));
      case "POST /pipeline": case "POST /merge_requests": case `POST /issues/${n}/notes`:
        sent.push({ path, body: JSON.parse(body) });
        return { web_url: "https://gitlab.example/x" };
    }
  };
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d)).on("end", () => {
      const allowed = req.headers["private-token"] === TOKEN;
      const value = allowed ? answer(req.method, req.url.replace("/api/v4/projects/5", ""), body) : undefined;
      res.statusCode = allowed ? (value ? 200 : 404) : 401;
      res.end(JSON.stringify(value ?? { message: allowed ? "404 Not found" : "401 Unauthorized" }));
    });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${server.address().port}`;

  let count = 0;
  /** Runs one pipeline of the file that .gitlab/replaymill.yml picks for these inputs. */
  async function pipeline(inputs, extra = {}) {
    const [head, body] = parseAllDocuments(readFileSync(join(repo, ".gitlab/replaymill.yml"), "utf8")).map((d) => d.toJS());
    if (!head.spec.inputs.run.options.includes(inputs.run)) throw new Error(`Unknown input: ${inputs.run}`);
    const input = (s) => s.replace(/\$\[\[ inputs\.(\w+) \]\]/g, (_, k) => inputs[k] ?? head.spec.inputs[k].default);
    const { jobs, stages, variables } = readPipeline(join(repo, input(body.include[0].local)));
    const run = join(root, `pipeline-${++count}`);
    const results = {};
    const logs = {};
    failed = [];
    jobs.sort((a, b) => stages.indexOf(a.stage ?? "test") - stages.indexOf(b.stage ?? "test"));
    for (const job of jobs) {
      if ((job.when === "on_failure") !== failed.length > 0) { results[job.name] = "skipped"; continue; }
      const checkout = join(run, job.name, "checkout");
      const jobBin = join(run, job.name, "bin");
      mkdirSync(jobBin, { recursive: true });
      git(root, "clone", "-q", "--depth", "1", `file://${origin}`, checkout);
      for (const d of job.dependencies ?? []) {
        if (existsSync(join(run, "artifacts", d))) cpSync(join(run, "artifacts", d), checkout, { recursive: true });
      }
      const scoped = {
        "factory/agent": { ANTHROPIC_API_KEY: "sk-mocked" }, "factory/repository": { FACTORY_GITLAB_TOKEN: TOKEN },
      }[job.environment?.name] ?? {};
      const own = { ...variables, ...job.variables };
      // These point to the Docker service of the job. Here, the job uses the Docker of this computer.
      for (const k of Object.keys(own)) if (k.startsWith("DOCKER_")) delete own[k];
      // Not spawnSync, because the stand-in for GitLab runs in this process.
      const child = spawn("bash", ["-e", "-o", "pipefail", "-c", job.commands.join("\n")], {
        cwd: checkout, stdio: ["ignore", "pipe", "pipe"],
        env: {
          PATH: [jobBin, bin, process.env.PATH].join(delimiter), HOME: join(run, job.name), JOB_BIN: jobBin,
          CI_PROJECT_DIR: checkout, CI_PROJECT_ID: "5", CI_PROJECT_URL: `${url}/o/sample`, CI_API_V4_URL: `${url}/api/v4`, CI_SERVER_HOST: "gitlab.example",
          CI_DEFAULT_BRANCH: "main", CI_COMMIT_BRANCH: "main", CI_COMMIT_REF_NAME: "main", CI_PIPELINE_ID: "50", CI_JOB_ID: "1",
          CI_PIPELINE_URL: "https://gitlab.example/p/50", CI_JOB_TOKEN: "job-token",
          GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `url.${origin}.insteadOf`, GIT_CONFIG_VALUE_0: `${url.replace("://", "://oauth2@")}/o/sample.git`,
          ...own, FACTORY_ISSUE: input(body.variables.FACTORY_ISSUE), ...scoped, ...extra,
        },
      });
      logs[job.name] = "";
      for (const s of [child.stdout, child.stderr]) s.on("data", (d) => (logs[job.name] += d));
      const code = await new Promise((done) => child.on("close", done));
      results[job.name] = code === 0 ? "success" : "failed";
      if (code !== 0) failed.push(job.name);
      if (job.artifacts && (code === 0 || job.artifacts.when === "always")) {
        for (const p of job.artifacts.paths) {
          if (existsSync(join(checkout, p))) cpSync(join(checkout, p), join(run, "artifacts", job.name, p), { recursive: true });
        }
      }
    }
    return { jobs: results, logs };
  }

  return {
    close: () => server.close(),
    /** Labels an issue: the webhook starts one pipeline, and that one asks GitLab to start the factory. */
    async label(number, title, description) {
      issue = { iid: number, title, description, state: "opened", confidential: false, labels: ["factory"] };
      sent = [];
      const payload = join(root, "payload.json");
      put(payload, JSON.stringify({
        object_kind: "issue", object_attributes: { iid: number, state: "opened" }, changes: { labels: { previous: [], current: [{ title: "factory" }] } },
      }));
      const start = await pipeline({ run: "start" }, { TRIGGER_PAYLOAD: payload });
      const request = sent.shift();
      if (request?.path !== "/pipeline") throw new Error(`The label did not start the factory:\n${start.logs.start}`);
      return { ...await pipeline(request.body.inputs), sent };
    },
  };
}
