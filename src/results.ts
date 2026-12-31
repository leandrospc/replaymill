import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DIR } from "./config.js";
import { report, type TrialResults } from "./report.js";

const root = (repo: string) => join(repo, DIR, "results");

/** Replaces a file in one step, so that a crash leaves the old version or the new one, never half of one. */
async function replace(path: string, text: string) {
  await writeFile(`${path}.tmp`, text);
  await rename(`${path}.tmp`, path);
}

/** Creates the folder of a trial. */
export async function createResults(repo: string, startedAt: string): Promise<string> {
  const dir = join(root(repo), startedAt.replace(/[:.]/g, "-"));
  await mkdir(dir, { recursive: true });
  return dir;
}

/** Returns a function that saves the results. Runs finish side by side, so it saves one version at a time. */
export function saver(dir: string, results: TrialResults): () => Promise<void> {
  let last: Promise<void> = Promise.resolve();
  return () => {
    const write = async () => {
      await replace(join(dir, "results.json"), JSON.stringify(results, null, 2) + "\n");
      await replace(join(dir, "report.md"), report(results));
    };
    // A failed save does not stop later ones. Its own caller still gets the error.
    last = last.catch(() => {}).then(write);
    return last;
  };
}

/** The newest trial that `accept` takes. Passes over trials that stopped before they saved anything. */
export async function latestResults(
  repo: string, accept = (r: TrialResults) => r.runs.length > 0,
): Promise<{ dir: string; results: TrialResults } | undefined> {
  const names = await readdir(root(repo)).catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return [];
    throw e;
  });
  for (const name of names.sort().reverse()) {
    const dir = join(root(repo), name);
    const path = join(dir, "results.json");
    const text = await readFile(path, "utf8").catch((e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT" || e.code === "ENOTDIR") return undefined;
      throw e;
    });
    if (text === undefined) continue;
    let results: TrialResults;
    try {
      results = JSON.parse(text) as TrialResults;
    } catch {
      throw new Error(`${path} is damaged. Delete the folder ${dir} to use the trial before it.`);
    }
    if (accept(results)) return { dir, results };
  }
  return undefined;
}
