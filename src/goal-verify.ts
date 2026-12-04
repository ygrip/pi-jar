import { spawn } from "node:child_process";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validCheck } from "./goals.ts";

type CommandResult = { ok: boolean; output: string };
const MAX_OUTPUT = 128 * 1024;

/** Bounded, no-shell command. A worktree is checkout isolation, not an OS security sandbox. */
function run(cwd: string, argv: readonly string[], env: NodeJS.ProcessEnv, ms: number, signal?: AbortSignal): Promise<CommandResult> {
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve({ ok: false, output: "aborted" }); return; }
    const unix = process.platform !== "win32";
    const child = spawn(argv[0]!, argv.slice(1), { cwd, env, shell: false, detached: unix, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    let stopReason = "";
    let settled = false;
    let drain: NodeJS.Timeout | undefined;
    const stop = (reason: string) => {
      if (stopReason || settled) return;
      stopReason = reason;
      try {
        if (unix && child.pid) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch { /* may already be closed */ }
      if (!drain) drain = setTimeout(abandonPipes, 250);
    };
    const abort = () => stop("aborted");
    const timer = setTimeout(() => stop("timed out"), ms);
    signal?.addEventListener("abort", abort, { once: true });
    const finish = (ok: boolean, report?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (drain) clearTimeout(drain);
      signal?.removeEventListener("abort", abort);
      resolve({ ok: ok && !stopReason, output: stopReason || report || output.trim() });
    };
    function abandonPipes(): void {
      // A subprocess that escaped the approved tooling's process group can retain its pipes
      // after the leader exits. Never success or wait indefinitely on that unknown state.
      finish(false, "process output did not close");
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
    }
    if (signal?.aborted) abort();
    const collect = (part: Buffer) => {
      if (output.length >= MAX_OUTPUT) return;
      output += part.toString().slice(0, MAX_OUTPUT - output.length);
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    child.once("error", (error) => finish(false, error.message));
    child.once("exit", () => { if (!drain && !settled) drain = setTimeout(() => { stop("process output did not close"); abandonPipes(); }, 250); });
    child.once("close", (code) => finish(code === 0));
  });
}

function gitEnv(): NodeJS.ProcessEnv {
  return { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null", GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0" };
}

const git = (cwd: string, args: string[], signal?: AbortSignal) =>
  run(cwd, ["git", "-c", "core.hooksPath=" + (process.platform === "win32" ? "NUL" : "/dev/null"), "-c", "core.fsmonitor=false", ...args], gitEnv(), 10000, signal);

/** Clean tracked and untracked state, bound to the repo's current full commit. */
export async function goalCandidate(cwd: string, signal?: AbortSignal): Promise<string | undefined> {
  const commit = await git(cwd, ["rev-parse", "--verify", "HEAD^{commit}"], signal);
  if (!commit.ok || !/^[a-f0-9]{40}([a-f0-9]{24})?$/.test(commit.output)) return undefined;
  const status = await git(cwd, ["status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none"], signal);
  if (!status.ok || status.output || signal?.aborted) return undefined;
  const after = await git(cwd, ["rev-parse", "--verify", "HEAD^{commit}"], signal);
  return after.ok && after.output === commit.output ? commit.output : undefined;
}

export async function verifyGoalCheck(cwd: string, argv: readonly string[], signal?: AbortSignal): Promise<{ commit?: string; error?: string }> {
  if (!validCheck(argv)) return { error: "invalid approved check" };
  if (process.platform === "win32") return { error: "goal verification currently requires POSIX process-group isolation" };
  const commit = await goalCandidate(cwd, signal);
  if (!commit) return { error: "verification requires a clean, committed Git candidate" };
  const temp = await mkdtemp(join(tmpdir(), "pi-jar-goal-"));
  const worktree = join(temp, "checkout");
  const home = join(temp, "home");
  let result: { commit?: string; error?: string } = { error: "verification did not complete" };
  let added = false;
  try {
    await mkdir(home, { mode: 0o700 });
    const creation = await git(cwd, ["worktree", "add", "--detach", worktree, commit], signal);
    if (!creation.ok) return { error: "could not create detached verification worktree: " + creation.output.slice(0, 300) };
    added = true;
    const check = await run(worktree, argv, { ...gitEnv(), HOME: home, TMPDIR: temp, CI: "true" }, 120000, signal);
    if (!check.ok) result = { error: "approved check failed: " + check.output.slice(-500) };
    else if (await goalCandidate(cwd, signal) !== commit) result = { error: "candidate changed during verification" };
    else result = { commit };
  } finally {
    if (added) {
      const cleanup = await git(cwd, ["worktree", "remove", "--force", worktree]);
      if (!cleanup.ok) result = { error: "could not remove the verification worktree at " + worktree };
      else await rm(temp, { recursive: true, force: true });
    } else {
      // A cancelled add may have registered the worktree before its result was observed.
      // Try the exact owned path; never prune, sweep or touch any other worktree.
      await git(cwd, ["worktree", "remove", "--force", worktree]);
      await rm(temp, { recursive: true, force: true });
    }
  }
  return result;
}
