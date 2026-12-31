import { chmod, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import type { Config } from "./config.js";
import { exec, type ExecResult } from "./exec.js";
import { ownerLabel, willUseDocker } from "./workspace.js";

export const sh = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** Runs the project's own commands, in Docker unless the config says otherwise. */
export class Sandbox {
  readonly label = `replaymill=${randomUUID()}`;

  constructor(private config: Config, private dir: string) {}

  private argv(command: string, network: boolean): string[] {
    const { config, dir } = this;
    if (config.isolation === "local") {
      // A short, fixed environment, so that project code does not see your keys.
      const env = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", LANG: "C.UTF-8", ...config.env };
      return ["env", "-i", ...Object.entries(env).map(([k, v]) => `${k}=${v}`), "sh", "-c", command];
    }
    willUseDocker();
    const user = process.getuid ? ["--user", `${process.getuid()}:${process.getgid!()}`] : [];
    return [
      "docker", "run", "--rm", "--init", "--label", this.label, "--label", ownerLabel, ...user,
      "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", "1024",
      ...(network ? [] : ["--network", "none"]),
      "--mount", `type=bind,source=${dir},target=/work`, "--workdir", "/work",
      "-e", "HOME=/tmp", "-e", "LANG=C.UTF-8",
      ...Object.entries(config.env).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
      config.image, "sh", "-c", command,
    ];
  }

  private async run(command: string, network: boolean): Promise<ExecResult> {
    const [cmd, ...args] = this.argv(command, network);
    const r = await exec(cmd!, args, { cwd: this.dir, timeoutMs: this.config.testTimeoutMinutes * 60_000 });
    if (r.timedOut) await this.stop();
    // Docker uses 125 for its own failures, such as a missing image.
    if (this.config.isolation === "docker" && r.code === 125) throw new Error(`Docker could not start ${this.config.image}: ${r.stderr.trim()}`);
    return r;
  }

  async setup() {
    if (!this.config.setup) return;
    const r = await this.run(this.config.setup, true);
    if (r.code !== 0) throw new Error(`Setup failed${r.timedOut ? " (time limit)" : ""}: ${tail(r)}`);
  }

  test() {
    return this.run(this.config.test, false);
  }

  /** Writes a script that lets the agent run the tests and nothing else. */
  async writeTestScript(path: string) {
    const argv = this.argv(this.config.test, false).map(sh).join(" ");
    await writeFile(path, `#!/bin/sh\ncd ${sh(this.dir)} && exec ${argv}\n`);
    await chmod(path, 0o755);
  }

  /** Stops containers left over from this sandbox. */
  async stop() {
    if (this.config.isolation !== "docker") return;
    const ids = (await exec("docker", ["ps", "-q", "--filter", `label=${this.label}`])).stdout.split("\n").filter(Boolean);
    if (ids.length) await exec("docker", ["kill", ...ids]);
  }
}

export function tail(r: ExecResult, lines = 15): string {
  return `${r.stdout}\n${r.stderr}`.replace(/\x1b\[[0-9;]*m/g, "").trim().split("\n").slice(-lines).join("\n");
}

/** The names of the failing tests in common formats, or else the last line of the output. */
export function failures(r: ExecResult): string {
  const found = tail(r, 5000).split("\n").map((l) => l.trim())
    .filter((l) => /^(FAILED \S|ERROR \S+::|not ok \d|--- FAIL: |✖ (?!failing tests)|● .+ › |test \S+ \.\.\. FAILED)/.test(l));
  const names = [...new Set(found)];
  if (!names.length) return tail(r, 1);
  return names.slice(0, 3).join("; ") + (names.length > 3 ? `; and ${names.length - 3} more` : "");
}
