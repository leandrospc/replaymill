import { mkdir, readdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { stringify } from "yaml";
import { DIR, globs, readYaml, type Config } from "./config.js";
import { git, parseNumstat, type FileChange } from "./git.js";

export type Size = "small" | "medium" | "large";

export interface Task {
  id: string;
  commit: string;
  type: string;
  size: Size;
  /** False until someone has checked the request. */
  reviewed: boolean;
  request: string;
}

export interface Candidate {
  commit: string;
  subject: string;
  body: string;
  code: FileChange[];
  size: Size;
}

export function sizeOf(code: FileChange[]): Size {
  const lines = code.reduce((n, f) => n + f.lines, 0);
  if (lines <= 20 && code.length <= 2) return "small";
  return lines <= 100 && code.length <= 6 ? "medium" : "large";
}

export function guessType(subject: string): string {
  const s = subject.toLowerCase();
  if (/^(fix|bug|hotfix|revert)\b|\b(fix(es|ed)?|bug|regression|crash|broken)\b/.test(s)) return "bug fix";
  if (/^(feat|feature|add|support|allow|implement|introduce)\b|\b(add|support|allow)s?\b/.test(s)) return "feature";
  return "maintenance";
}

/** Past changes on the current branch that touched both code and tests, newest first. */
export async function candidates(repo: string, config: Config, scan: number): Promise<Candidate[]> {
  const isTest = globs(config.tests);
  const isIgnored = globs(config.ignore);
  const log = await git(["log", "--first-parent", `-${scan}`, "--format=%H%x1f%P%x1f%s%x1f%b%x1e"], { cwd: repo });
  const found: Candidate[] = [];
  for (const entry of log.split("\x1e")) {
    const [commit, parents, subject, body] = entry.trimStart().split("\x1f");
    const parent = parents?.split(" ")[0];
    if (!commit || !parent) continue;
    const stat = await git(["diff", "--no-ext-diff", "--no-renames", "--numstat", "-z", parent, commit], { cwd: repo })
      .catch(() => ""); // The parent is missing at the edge of a shallow clone.
    const files = parseNumstat(stat);
    const code = files.filter((f) => !isTest(f.path) && !isIgnored(f.path));
    if (!code.length || !files.some((f) => isTest(f.path))) continue;
    found.push({ commit, subject: subject!, body: body ?? "", code, size: sizeOf(code) });
  }
  return found;
}

/** Alternates between sizes, largest first, so that a trial is not made only of easy tasks. */
export function spread(list: Candidate[]): Candidate[] {
  const groups = (["large", "medium", "small"] as const).map((s) => list.filter((c) => c.size === s));
  const out: Candidate[] = [];
  for (let i = 0; out.length < list.length; i++) {
    for (const g of groups) if (g[i]) out.push(g[i]!);
  }
  return out;
}

export function draftRequest(c: Candidate): string {
  // A merge commit's subject says nothing; its body holds the title of the change.
  const text = /^Merge (pull request|branch)/.test(c.subject) ? c.body : `${c.subject}\n\n${c.body}`;
  return text
    .split("\n")
    .filter((l) => !/^(co-authored-by|signed-off-by|reviewed-by|change-id):/i.test(l.trim()))
    .join("\n")
    .replace(/\s*\((#\d+|![\d]+)\)/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function toTask(c: Candidate): Task {
  const pr = /\(#(\d+)\)\s*$/.exec(c.subject)?.[1] ?? /^Merge pull request #(\d+)/.exec(c.subject)?.[1];
  const request = draftRequest(c);
  return {
    id: pr ? `pr-${pr}` : c.commit.slice(0, 10),
    commit: c.commit,
    type: guessType(request.split("\n")[0] ?? ""),
    size: c.size,
    reviewed: false,
    request,
  };
}

const dir = (repo: string) => join(repo, DIR, "tasks");

export async function saveTask(repo: string, t: Task): Promise<string> {
  await mkdir(dir(repo), { recursive: true });
  const path = join(dir(repo), `${t.id}.yml`);
  const head = `# Edit "request" so that someone who has not seen the change could do it.
# State any exact output the tests expect, but do not describe the solution.
# Then set "reviewed" to true.
`;
  await writeFile(path, head + stringify(t));
  return path;
}

export const taskExists = (repo: string, id: string) => existsSync(join(dir(repo), `${id}.yml`));

export async function loadTasks(repo: string, only?: string[]): Promise<Task[]> {
  const names = existsSync(dir(repo)) ? (await readdir(dir(repo))).filter((n) => /\.ya?ml$/.test(n)).sort() : [];
  const tasks: Task[] = [];
  for (const n of names) {
    const t = await readYaml(join(dir(repo), n)) as Task;
    if (!t || !/^[\w.-]+$/.test(String(t.id)) || !/^[0-9a-f]{7,64}$/.test(String(t.commit)) || !String(t.request ?? "").trim()) {
      throw new Error(`${join(dir(repo), n)} needs a valid id, commit and request.`);
    }
    tasks.push({ ...t, id: String(t.id), commit: String(t.commit) });
  }
  if (!only?.length) return tasks;
  const missing = only.filter((id) => !tasks.some((t) => t.id === id));
  if (missing.length) throw new Error(`No such task: ${missing.join(", ")}`);
  return tasks.filter((t) => only.includes(t.id));
}
