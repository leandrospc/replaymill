import { spawn } from "node:child_process";
import { existsSync } from "node:fs";

export interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface ExecOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  input?: string;
  timeoutMs?: number;
}

/** Runs a program without a shell. Never rejects because of a non-zero exit code. */
export function exec(cmd: string, args: string[], opts: ExecOptions = {}): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
      // Its own process group, so that a timeout also stops grandchildren.
      detached: true,
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let timedOut = false;
    const kill = (signal: NodeJS.Signals) => {
      try {
        process.kill(-child.pid!, signal);
      } catch {
        // Already gone.
      }
    };
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          kill("SIGTERM");
          setTimeout(() => kill("SIGKILL"), 5000).unref();
        }, opts.timeoutMs)
      : undefined;
    // SIGTERM lets "docker run" stop its container.
    const onExit = () => kill("SIGTERM");
    // Before other listeners, which remove the files that the program may still use.
    process.prependOnceListener("exit", onExit);
    const cleanup = () => {
      clearTimeout(timer);
      process.removeListener("exit", onExit);
    };
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d: Buffer) => err.push(d));
    child.stdin.on("error", () => {}); // The program may exit without reading its input.
    child.on("error", (e: NodeJS.ErrnoException) => {
      cleanup();
      // Node reports a missing folder in the same way as a missing program.
      const why = e.code !== "ENOENT" ? e.message
        : opts.cwd && !existsSync(opts.cwd) ? `the folder ${opts.cwd} does not exist` : "it is not installed, or not in your PATH";
      reject(new Error(`Could not run ${cmd}: ${why}`));
    });
    child.on("close", (code) => {
      cleanup();
      resolve({
        code,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
        timedOut,
      });
    });
    child.stdin.end(opts.input ?? "");
  });
}

/** Runs `worker` over `items`, at most `limit` at a time, keeping the order of results. */
export async function mapLimit<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await worker(items[i]!, i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  return results;
}
