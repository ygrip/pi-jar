import { spawn } from "node:child_process";
import { mkdtemp, mkdir, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { validCheck } from "./goals.ts";

type CommandResult = { ok: boolean; output: string; failure?: "infrastructure" | "check" };
export type GoalVerificationFailureKind = "precondition" | "infrastructure" | "check";
export type GoalVerificationResult = { commit?: string; error?: string; kind?: GoalVerificationFailureKind };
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
    const finish = (ok: boolean, report?: string, failure?: "infrastructure" | "check") => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (drain) clearTimeout(drain);
      signal?.removeEventListener("abort", abort);
      const succeeded = ok && !stopReason;
      const result: CommandResult = { ok: succeeded, output: stopReason || report || output.trim() };
      if (!succeeded) {
        result.failure = failure ?? "infrastructure";
        if (stopReason) result.failure = "infrastructure";
      }
      resolve(result);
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
    child.once("close", (code, signal) => {
      if (signal) { finish(false, "process terminated by " + signal, "infrastructure"); return; }
      if (code === 0) { finish(true); return; }
      finish(false, undefined, "check");
    });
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

export async function verifyGoalCheck(cwd: string, argv: readonly string[], signal?: AbortSignal, expectedCommit?: string): Promise<GoalVerificationResult> {
  if (!validCheck(argv)) return { error: "invalid approved check", kind: "precondition" };
  if (process.platform === "win32") return { error: "goal verification currently requires POSIX process-group isolation", kind: "precondition" };
  let commit: string | undefined;
  try {
    commit = await goalCandidate(cwd, signal);
  } catch (error) {
    return { error: "could not inspect the Git candidate: " + String(error).slice(0, 300), kind: "precondition" };
  }
  if (!commit) return { error: "verification requires a clean, committed Git candidate", kind: "precondition" };
  if (expectedCommit && commit !== expectedCommit) return { error: "verification candidate changed before the check", kind: "precondition" };
  let root: string;
  let workingDirectory: string;
  try {
    const repository = await git(cwd, ["rev-parse", "--show-toplevel"], signal);
    if (!repository.ok) return { error: "could not find the Git repository root", kind: "precondition" };
    root = await realpath(repository.output);
    const actualCwd = await realpath(cwd);
    const projectPath = relative(root, actualCwd);
    if (isAbsolute(projectPath) || projectPath === ".." || projectPath.startsWith(".." + sep)) {
      return { error: "verification directory is outside its Git repository", kind: "precondition" };
    }
    workingDirectory = projectPath;
  } catch (error) {
    return { error: "could not resolve the verification directory: " + String(error).slice(0, 300), kind: "precondition" };
  }
  const temp = await mkdtemp(join(tmpdir(), "pi-jar-goal-"));
  const worktree = join(temp, "checkout");
  const home = join(temp, "home");
  let result: GoalVerificationResult = { error: "verification did not complete", kind: "infrastructure" };
  let added = false;
  try {
    await mkdir(home, { mode: 0o700 });
    const creation = await git(cwd, ["worktree", "add", "--detach", worktree, commit], signal);
    if (!creation.ok) throw new Error("could not create detached verification worktree: " + creation.output.slice(0, 300));
    added = true;
    const checkDirectory = resolve(worktree, workingDirectory);
    const worktreeRealPath = await realpath(worktree);
    const checkRealPath = await realpath(checkDirectory);
    const pathFromWorktree = relative(worktreeRealPath, checkRealPath);
    if (isAbsolute(pathFromWorktree) || pathFromWorktree === ".." || pathFromWorktree.startsWith(".." + sep)) {
      result = { error: "verification directory resolves outside the detached worktree", kind: "precondition" };
    } else if (!(await stat(checkRealPath)).isDirectory()) {
      result = { error: "verification directory is not a directory", kind: "precondition" };
    } else {
      const check = await run(checkRealPath, argv, { ...gitEnv(), HOME: home, TMPDIR: temp, CI: "true" }, 120000, signal);
      if (!check.ok) {
        if (check.failure === "check") result = { error: "approved check failed: " + check.output.slice(-500), kind: "check" };
        else result = { error: "verification infrastructure failed: " + check.output.slice(-500), kind: "infrastructure" };
      } else if (await goalCandidate(cwd, signal) !== commit) result = { error: "candidate changed during verification", kind: "infrastructure" };
      else result = { commit };
    }
  } catch (error) {
    result = { error: "verification infrastructure failed: " + String(error).slice(0, 500), kind: "infrastructure" };
  } finally {
    try {
      if (added) {
        const cleanup = await git(cwd, ["worktree", "remove", "--force", worktree]);
        if (!cleanup.ok) result = { error: "could not remove the verification worktree at " + worktree, kind: "infrastructure" };
        else await rm(temp, { recursive: true, force: true });
      } else {
        // A cancelled add may have registered the worktree before its result was observed.
        // Try the exact owned path; never prune, sweep or touch any other worktree.
        await git(cwd, ["worktree", "remove", "--force", worktree]);
        await rm(temp, { recursive: true, force: true });
      }
    } catch (error) {
      result = { error: "could not clean up verification worktree: " + String(error).slice(0, 300), kind: "infrastructure" };
    }
  }
  return result;
}
