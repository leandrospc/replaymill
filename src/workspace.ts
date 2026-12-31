import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { homedir, hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { exec } from "./exec.js";

// Each working copy and container carries the computer and process that made it. A process that was
// killed cannot clean up, so the next one uses this to find what it left.
const HOST = createHash("sha256").update(hostname()).digest("hex").slice(0, 8);
const LABEL = "replaymill.owner";
const OWNER = `${HOST}-${process.pid}`;

/** Marks a container as belonging to this process. */
export const ownerLabel = `${LABEL}=${OWNER}`;

const open = new Set<string>();
let usesDocker = false;

/** Called before the first container starts, so that a crash also stops containers. */
export function willUseDocker() {
  usesDocker = true;
}

/** Working copies live outside the repository, so that the agent cannot walk up into it. */
function baseDir(): string {
  const base = join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "replaymill");
  // The agent may run only one exact command, the path of the test script, so that path cannot need quotes.
  return /[^\w./-]/.test(base) ? join(tmpdir(), "replaymill") : base;
}

export async function workspace(): Promise<string> {
  const base = baseDir();
  await mkdir(base, { recursive: true });
  const dir = await mkdtemp(join(base, `run-${OWNER}-`));
  open.add(dir);
  return dir;
}

/**
 * Lets the owner delete everything in `dir`. Some tools, such as Go, make their downloads read-only.
 * The rm that failed may still be deleting other files, so ones that are gone are not a problem.
 */
async function unlock(dir: string): Promise<void> {
  await chmod(dir, 0o700).catch(() => {});
  for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (e.isDirectory()) await unlock(join(dir, e.name));
  }
}

/** Never throws. A copy that cannot be removed now is tried again by a later command. */
export async function remove(dir: string): Promise<boolean> {
  const once = () => rm(dir, { recursive: true, force: true, maxRetries: 3 });
  try {
    await once().catch(async () => {
      await unlock(dir);
      await once();
    });
    open.delete(dir);
    return true;
  } catch {
    return false;
  }
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** The owner's process id, if the owner ran on this computer and is gone. */
function deadOwner(owner: string): boolean {
  const [host, pid] = owner.split("-");
  return host === HOST && /^\d+$/.test(pid ?? "") && !isRunning(Number(pid));
}

/** Removes what earlier processes left when they were killed. Returns the number of working copies removed. */
export async function removeLeftovers(docker: boolean): Promise<number> {
  if (docker) {
    const r = await exec("docker", ["ps", "-a", "--filter", `label=${LABEL}`, "--format", `{{.ID}} {{.Label "${LABEL}"}}`]);
    const ids = r.stdout.split("\n").map((l) => l.trim().split(" ")).filter(([id, owner]) => id && deadOwner(owner ?? "")).map(([id]) => id!);
    if (ids.length) await exec("docker", ["rm", "-f", ...ids]);
  }
  const base = baseDir();
  let removed = 0;
  for (const name of await readdir(base).catch(() => [])) {
    const owner = /^run-([0-9a-f]{8}-\d+)-/.exec(name)?.[1];
    if (owner && deadOwner(owner) && await remove(join(base, name))) removed++;
  }
  return removed;
}

// Also runs after Ctrl+C and after an unexpected error. Only synchronous work is possible here.
process.on("exit", () => {
  if (!open.size) return;
  if (usesDocker) {
    const ids = spawnSync("docker", ["ps", "-q", "--filter", `label=${ownerLabel}`], { encoding: "utf8", timeout: 10_000 }).stdout?.split("\n").filter(Boolean);
    if (ids?.length) spawnSync("docker", ["kill", ...ids], { timeout: 20_000 });
  }
  for (const dir of open) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // A later command tries again.
    }
  }
});
