import { spawn, type ChildProcess } from "node:child_process";
import { signalProcessTree } from "./async-process.ts";
import { resolveShellLaunch } from "./shell-platform.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { safeLine } from "./diff-view.ts";
import { cleanText } from "./status.ts";

export const SHELL_TOOL = "jar_shell";
export const SHELL_MESSAGE = "pi-jar.shell";
export const MAX_RUNNING_SHELLS = 8;
const MAX_KEPT_SHELLS = 20;
const MAX_LINES = 2000;
const LINE_PRUNE_BATCH = 128;
const MAX_LINE_CHARS = 2000;
/** Per-job cap. Alone it would let every retained job pin ~1 MiB of logs. */
const MAX_RETAINED_CHARS = 1024 * 1024;
/** All jobs together. Floors below (8 live tails + 20 compact tails) stay well under it. */
const DEFAULT_BUDGET_CHARS = 4 * 1024 * 1024;
/** Budget pressure never trims a live job below this, so services stay observable. */
const DEFAULT_LIVE_TAIL_CHARS = 64 * 1024;
const MAX_TOOL_OUTPUT_CHARS = 32 * 1024;
/** A surfaced finished job keeps exactly what one `output` call can return. */
const COMPACT_TAIL_CHARS = MAX_TOOL_OUTPUT_CHARS;
const MAX_OUTPUT_LINES = 400;
const KILL_GRACE_MS = 3000;
const EXIT_DRAIN_MS = 250;
const MAX_COMMAND_CHARS = 30_000;
const MAX_RUNTIME_MS = 86_400_000;
/** start waits this long by default, so a quick job returns its result in one call instead of start → wait → output. */
const QUICK_START_WAIT_MS = 1500;
/** Trim 1/16 below a cap so a chatty job does not re-trim on every following line. */
const slack = (chars: number) => chars - (chars >> 4);

export type ShellStatus = "running" | "exited" | "killed" | "failed";
export interface ShellJob {
  id: string;
  name: string;
  command: string;
  cwd: string;
  pid?: number;
  startedAt: number;
  endedAt?: number;
  status: ShellStatus;
  exitCode?: number | null;
  signal?: string | null;
  error?: string;
  watch?: string;
  purpose?: "task" | "service";
  complete?: boolean;
  matched?: string;
  /** Wake the agent when the pattern matches or the process ends. */
  notify: boolean;
  lines: string[];
  /** Lines dropped from the front of the ring buffer. */
  dropped: number;
}
export type ShellEvent = { kind: "match" | "exit"; job: ShellJob };
export interface StartOptions { command: string; cwd: string; name?: string; watch?: string; notify?: boolean; purpose?: "task" | "service"; timeoutMs?: number; shellPath?: string }
export interface ShellManagerOptions {
  budgetChars?: number;
  liveTailChars?: number;
  resolveLaunch?: typeof resolveShellLaunch;
  platform?: NodeJS.Platform;
  signalTree?: typeof signalProcessTree;
}
/** One caller read: `missed` lines were trimmed before they were read, `skipped` unread lines
 * were retained but fell outside the requested line limit. */
export interface ShellRead { lines: string[]; missed: number; skipped: number }
export interface ShellStats {
  /** Processes still alive, including killed jobs in their grace period and draining trees. */
  live: number;
  finished: number;
  retainedChars: number;
  budgetChars: number;
  /** Live jobs marked purpose: service — expected long-lived processes, not leftovers. */
  services: number;
  oldestLiveStartedAt?: number;
  /** `pid` is reported only while the process group is alive; a finished pid may be reused. */
  jobs: Array<{ id: string; name: string; status: ShellStatus; purpose: "task" | "service"; pid?: number; chars: number }>;
}

const ANSI = /\x1b\][^\x07]*(?:\x07|\x1b\\)?|\x1b\[[0-?]*[ -/]*[@-~]|\x1b./g;

type Stream = "stdout" | "stderr";
interface PartialLine { text: string; read: number; order: number }
const STREAMS = ["stdout", "stderr"] as const;
const sanitize = (raw: string) => raw.replace(ANSI, "").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "").slice(0, MAX_LINE_CHARS);

interface ShellEntry {
  job: ShellJob;
  child?: ChildProcess;
  pattern?: RegExp;
  partials: Record<Stream, PartialLine>;
  outputOrder: number;
  leaderExited?: boolean;
  treeTerminationStarted?: boolean;
  treeKillSent?: boolean;
  terminationPending?: boolean;
  deadline?: ReturnType<typeof setTimeout>;
  /** Retained line characters, maintained incrementally with the manager total. */
  chars: number;
  /** Absolute index (`dropped` + offset) of the first line the agent has not read. Absolute, so
   * trimming never invalidates it; a cursor below `dropped` means trimmed lines went unread. */
  cursor: number;
  timer?: ReturnType<typeof setTimeout>;
  closeTimer?: ReturnType<typeof setTimeout>;
  finished?: boolean;
}

/** Long-running shell commands with bounded output and optional pattern watches. Retained logs
 * are bounded per job and globally; log pressure trims text, never processes. */
export class ShellManager {
  private jobs = new Map<string, ShellEntry>();
  private next = 1;
  private pending = new Map<string, ShellEvent>();
  private listeners = new Set<() => void>();
  private disposed = false;
  private retained = 0;
  private readonly budgetChars: number;
  private readonly liveTailChars: number;
  private readonly onEvent: (event: ShellEvent) => void;
  private readonly spawnShell: typeof spawn;
  private readonly resolveLaunch: typeof resolveShellLaunch;
  private readonly platform: NodeJS.Platform;
  private readonly signalTree: typeof signalProcessTree;
  onChange?: () => void;
  constructor(onEvent: (event: ShellEvent) => void, spawnShell: typeof spawn = spawn, options: ShellManagerOptions = {}) {
    this.onEvent = onEvent;
    this.spawnShell = spawnShell;
    this.resolveLaunch = options.resolveLaunch ?? resolveShellLaunch;
    this.platform = options.platform ?? process.platform;
    this.signalTree = options.signalTree ?? signalProcessTree;
    this.budgetChars = Math.max(1, Math.floor(options.budgetChars ?? DEFAULT_BUDGET_CHARS));
    this.liveTailChars = Math.max(0, Math.floor(options.liveTailChars ?? DEFAULT_LIVE_TAIL_CHARS));
  }

  list(): ShellJob[] { return [...this.jobs.values()].map(({ job }) => ({ ...job, lines: [...job.lines] })); }
  /** Read by the footer on every render: one shallow copy per job, never the output lines. */
  summaries(): Array<Omit<ShellJob, "lines">> {
    return [...this.jobs.values()].map(({ job }) => {
      const { lines: _lines, ...summary } = job;
      return summary;
    });
  }
  get(id: string): ShellJob | undefined { const entry = this.jobs.get(id); return entry && { ...entry.job, lines: [...entry.job.lines] }; }
  /** The agent saw these results: finished jobs drop everything but their compact summary. */
  acknowledge(ids: readonly string[]): void {
    for (const id of ids) { this.pending.delete(id); this.compact(id); }
  }
  /** Taken events are being delivered to the agent, which surfaces their results. */
  takeNotifications(): ShellEvent[] {
    const events = [...this.pending.values()];
    this.pending.clear();
    for (const event of events) this.compact(event.job.id);
    return events;
  }
  restoreNotifications(events: readonly ShellEvent[]): void {
    for (const event of events) if (this.jobs.has(event.job.id) && !this.pending.has(event.job.id)) this.pending.set(event.job.id, event);
  }
  pendingNotifications(): number { return this.pending.size; }
  /** Non-consuming status snapshots for immediate UI feedback; never copy or expose log lines. */
  notificationSnapshot(): ShellEvent[] { return [...this.pending.values()].map(event => ({ ...event, job: { ...event.job, lines: [] } })); }
  verificationPending(): Array<Omit<ShellJob, "lines">> {
    return [...this.jobs.values()].filter(entry => !entry.finished && entry.job.purpose !== "service").map(({ job }) => {
      const { lines: _lines, ...summary } = job;
      return summary;
    });
  }
  private emitEvent(kind: ShellEvent["kind"], job: ShellJob): void {
    if (!this.jobs.has(job.id) || this.disposed) return;
    // Terminal state supersedes readiness; queue metadata only, not duplicated log buffers.
    if (job.notify) this.pending.set(job.id, { kind, job: { ...job, lines: [] } });
    this.onEvent({ kind, job: { ...job, lines: job.lines.slice(-20) } });
  }
  async wait(ids: readonly string[], timeoutMs = 1000, signal?: AbortSignal): Promise<boolean> {
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > 30_000) throw new Error("waitMs must be between 0 and 30000");
    for (const id of ids) if (!this.jobs.has(id)) throw new Error("no shell " + id);
    if (this.disposed) throw new Error("shell session disposed");
    if (signal?.aborted) throw signal.reason ?? new Error("wait cancelled");
    const ready = () => ids.every(id => this.jobs.get(id)?.finished === true);
    if (ready() || timeoutMs === 0) return ready();
    return new Promise<boolean>((resolve, reject) => {
      const cleanup = () => { clearTimeout(timer); this.listeners.delete(check); signal?.removeEventListener("abort", abort); };
      const check = () => {
        if (this.disposed || ids.some(id => !this.jobs.has(id))) { cleanup(); reject(new Error("shell session disposed or result expired")); }
        else if (ready()) { cleanup(); resolve(true); }
      };
      const abort = () => { cleanup(); reject(signal?.reason ?? new Error("wait cancelled")); };
      const timer = setTimeout(() => { cleanup(); resolve(false); }, timeoutMs);
      this.listeners.add(check);
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort(); else check();
    });
  }
  running(): number {
    let count = 0;
    for (const { job } of this.jobs.values()) if (job.status === "running") count++;
    return count;
  }

  start(options: StartOptions): ShellJob {
    if (this.disposed) throw new Error("shell session disposed");
    const command = options.command.trim();
    if (!command) throw new Error("command is required");
    if (command.length > MAX_COMMAND_CHARS || command.includes("\0")) throw new Error("command is too long or contains NUL; put long commands in a script");
    if (options.timeoutMs !== undefined && (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1 || options.timeoutMs > MAX_RUNTIME_MS)) {
      throw new Error("timeoutMs must be a whole number from 1 to 86400000");
    }
    if ([...this.jobs.values()].filter((entry) => !entry.finished).length >= MAX_RUNNING_SHELLS) {
      throw new Error(`at most ${MAX_RUNNING_SHELLS} shells can be active at once; wait for a job to finish stopping or draining`);
    }
    const launch = this.resolveLaunch(command, options.shellPath);
    let pattern: RegExp | undefined;
    if (options.watch) {
      if (options.watch.length > 200) throw new Error("watch pattern is too long");
      try { pattern = new RegExp(options.watch); } catch (error) { throw new Error("invalid watch pattern: " + (error instanceof Error ? error.message : String(error))); }
    }
    this.prune();
    const id = "s" + this.next++;
    const job: ShellJob = { id, name: cleanText(options.name || command, 40), command, cwd: options.cwd, startedAt: Date.now(), status: "running",
      notify: options.notify ?? true, complete: false, purpose: options.purpose ?? (options.watch ? "service" : "task"), lines: [], dropped: 0, ...(options.watch ? { watch: options.watch } : {}) };
    const partial = (): PartialLine => ({ text: "", read: 0, order: 0 });
    const entry: ShellEntry = { job, partials: { stdout: partial(), stderr: partial() }, outputOrder: 0, chars: 0, cursor: 0, ...(pattern ? { pattern } : {}) };
    this.jobs.set(id, entry);
    let child: ChildProcess;
    try {
      // POSIX children own their process group; on Windows signalProcessTree uses taskkill /T.
      child = this.spawnShell(launch.executable, launch.args, { cwd: options.cwd, detached: process.platform !== "win32",
        windowsHide: true, shell: false, stdio: [launch.input === undefined ? "ignore" : "pipe", "pipe", "pipe"], env: launch.env });
    } catch (error) {
      this.fail(entry, error);
      return { ...job, lines: [] };
    }
    entry.child = child;
    if (child.pid !== undefined) job.pid = child.pid;
    for (const stream of STREAMS) {
      child[stream]?.setEncoding?.("utf8");
      child[stream]?.on("data", (chunk: Buffer | string) => {
        if (!entry.finished) this.receive(entry, stream, String(chunk));
      });
      child[stream]?.on("error", (error: Error) => this.fail(entry, error));
    }
    child.on("error", (error) => this.fail(entry, error));
    const complete = (code: number | null, signal: NodeJS.Signals | null) => {
      if (entry.finished) return;
      if (job.status === "running") job.status = "exited";
      job.exitCode = code;
      job.signal = signal;
      this.finish(entry);
    };
    child.once("close", complete);
    child.once("exit", (code, signal) => {
      if (entry.finished) return;
      entry.leaderExited = true;
      clearTimeout(entry.deadline);
      if (job.status === "running") job.status = "exited";
      job.exitCode = code;
      job.signal = signal;
      job.endedAt ??= Date.now();
      // Closing inherited pipes is bounded even when descendants outlive the leader.
      entry.closeTimer = setTimeout(() => {
        if (entry.finished) return;
        entry.job.status = "failed";
        entry.job.error = "process output did not close after the shell leader exited";
        complete(code, signal);
      }, EXIT_DRAIN_MS);
      entry.closeTimer.unref?.();
    });
    if (options.timeoutMs !== undefined) {
      const timeoutMs = options.timeoutMs;
      entry.deadline = setTimeout(() => {
        if (entry.finished || job.status !== "running") return;
        job.status = "failed";
        job.error = `timed out after ${timeoutMs}ms`;
        this.stop(entry);
      }, timeoutMs);
      entry.deadline.unref?.();
    }
    if (launch.input !== undefined) {
      if (!child.stdin) this.fail(entry, new Error("shell stdin unavailable"));
      else {
        child.stdin.on("error", (error: Error) => this.fail(entry, error));
        child.stdin.end(launch.input);
      }
    }
    this.onChange?.();
    return { ...job, lines: [] };
  }

  private receive(entry: ShellEntry, stream: Stream, text: string): void {
    const line = entry.partials[stream];
    const parts = (line.text + text).split("\n");
    line.text = parts.pop() ?? "";
    line.order = ++entry.outputOrder;
    if (parts.length) line.read = 0;
    for (const part of parts) this.push(entry, part);
    if (line.text.length > MAX_LINE_CHARS) {
      this.push(entry, line.text);
      line.text = "";
      line.read = 0;
    }
  }

  private partialLines(entry: ShellEntry, unread = false): string[] {
    return STREAMS.map((stream) => entry.partials[stream])
      .filter((line) => line.text.length > (unread ? line.read : 0))
      .sort((a, b) => a.order - b.order)
      .map((line) => sanitize(line.text));
  }

  private fail(entry: ShellEntry, error: unknown): void {
    if (entry.finished || entry.job.status !== "running") return;
    entry.job.status = "failed";
    entry.job.error = cleanText(error instanceof Error ? error.message : String(error), 360);
    if (entry.child?.pid !== undefined) this.stop(entry);
    else this.finish(entry);
  }

  private push(entry: ShellEntry, raw: string): void {
    // Disposed jobs are forgotten while their trees wind down; late output must not be counted.
    if (this.disposed) return;
    const line = sanitize(raw);
    const { job } = entry;
    job.lines.push(line);
    entry.chars += line.length;
    this.retained += line.length;
    // Bound both line count and retained characters. A shell that prints very wide lines should
    // not quietly reserve several MiB forever just because it has not reached MAX_LINES yet.
    if (job.lines.length > MAX_LINES + LINE_PRUNE_BATCH || entry.chars > MAX_RETAINED_CHARS) this.trim(entry, slack(MAX_RETAINED_CHARS), MAX_LINES);
    if (this.retained > this.budgetChars) this.enforceBudget();
    if (entry.pattern && job.matched === undefined && entry.pattern.test(line)) {
      job.matched = line;
      this.emitEvent("match", job);
    }
  }

  /** Drop oldest lines until at most `chars` characters and `lines` lines remain. One splice. */
  private trim(entry: ShellEntry, chars: number, lines = Infinity): void {
    const buffer = entry.job.lines;
    let count = 0;
    let released = 0;
    while (count < buffer.length && (entry.chars - released > chars || buffer.length - count > lines)) released += buffer[count++]!.length;
    if (!count) return;
    buffer.splice(0, count);
    entry.chars -= released;
    this.retained -= released;
    entry.job.dropped += count;
  }

  /** Over budget: shrink oldest finished jobs to their compact tail, then oldest live jobs to
   * their protected tail, then empty finished jobs. Jobs (≤ MAX_KEPT_SHELLS) iterate oldest
   * first; the slack target keeps this off the per-line path. Processes are never touched. */
  private enforceBudget(): void {
    const target = slack(this.budgetChars);
    for (const [floor, finished] of [[COMPACT_TAIL_CHARS, true], [this.liveTailChars, false], [0, true]] as const) {
      for (const entry of this.jobs.values()) {
        if (this.retained <= target) return;
        if (!!entry.finished === finished) this.trim(entry, Math.max(floor, entry.chars - (this.retained - target)));
      }
    }
  }

  /** Keep exit status, command, timestamps, watch match and a bounded tail once surfaced. */
  private compact(id: string): void {
    const entry = this.jobs.get(id);
    if (!entry?.finished) return;
    this.trim(entry, COMPACT_TAIL_CHARS, MAX_OUTPUT_LINES);
    // A finished job never reads its stream or matches again; release the process handle.
    delete entry.child;
    delete entry.pattern;
  }

  private finish(entry: ShellEntry): void {
    if (entry.finished || entry.terminationPending) return;
    entry.finished = true;
    for (const line of this.partialLines(entry)) this.push(entry, line);
    for (const name of STREAMS) { entry.partials[name].text = ""; entry.partials[name].read = 0; }
    entry.job.complete = true;
    entry.job.endedAt ??= Date.now();
    clearTimeout(entry.timer);
    clearTimeout(entry.closeTimer);
    clearTimeout(entry.deadline);
    if (entry.child && this.platform !== "win32" && !entry.treeKillSent) {
      // A leader may close while descendants ignore SIGTERM; kill the group before releasing it.
      void this.signalTree(entry.child, "SIGKILL", this.platform);
    } else if (entry.child && !entry.treeTerminationStarted && !entry.leaderExited) {
      entry.treeTerminationStarted = true;
      void this.signalTree(entry.child, undefined, this.platform);
    }
    entry.child?.stdin?.destroy?.();
    entry.child?.stdout?.destroy?.();
    entry.child?.stderr?.destroy?.();
    this.emitEvent("exit", entry.job);
    for (const listener of [...this.listeners]) listener();
    this.onChange?.();
  }

  /** Last `count` lines (1–400) for display; never moves the agent's read cursor. */
  output(id: string, count = 40): string[] {
    const entry = this.jobs.get(id);
    if (!entry) throw new Error("no shell " + id);
    const limit = Math.max(1, Math.min(MAX_OUTPUT_LINES, Math.floor(count)));
    const partials = this.partialLines(entry);
    return [...entry.job.lines.slice(-limit), ...partials].slice(-limit);
  }

  /** The agent's read: lines since its cursor (newest `count` kept), or the trailing window with
   * `all`. Either way the cursor moves to the end, so the next read returns only newer lines.
   * An unterminated last line is shown only when it grew since the previous read. */
  read(id: string, count = 40, all = false): ShellRead {
    const entry = this.jobs.get(id);
    if (!entry) throw new Error("no shell " + id);
    const { job } = entry;
    let result: ShellRead;
    if (all) result = { lines: this.output(id, count), missed: 0, skipped: 0 };
    else {
      const limit = Math.max(1, Math.min(MAX_OUTPUT_LINES, Math.floor(count)));
      const partials = this.partialLines(entry, true);
      const first = Math.max(0, entry.cursor - job.dropped);
      const skipped = Math.max(0, job.lines.length - first + partials.length - limit);
      const lines = [...job.lines.slice(first + skipped), ...partials].slice(-limit);
      result = { lines, missed: Math.max(0, job.dropped - entry.cursor), skipped };
    }
    entry.cursor = job.dropped + job.lines.length;
    for (const stream of STREAMS) entry.partials[stream].read = entry.partials[stream].text.length;
    return result;
  }

  /** Diagnostics snapshot, computed on demand in one pass over ≤ MAX_KEPT_SHELLS jobs. */
  stats(): ShellStats {
    let live = 0;
    let services = 0;
    let partials = 0;
    let oldestLiveStartedAt: number | undefined;
    const jobs: ShellStats["jobs"] = [];
    for (const entry of this.jobs.values()) {
      const { job } = entry;
      const purpose = job.purpose ?? "task";
      const partialChars = STREAMS.reduce((chars, key) => chars + entry.partials[key].text.length, 0);
      partials += partialChars;
      if (!entry.finished) {
        live++;
        if (purpose === "service") services++;
        if (oldestLiveStartedAt === undefined || job.startedAt < oldestLiveStartedAt) oldestLiveStartedAt = job.startedAt;
      }
      jobs.push({ id: job.id, name: job.name, status: job.status, purpose, chars: entry.chars + partialChars, ...(!entry.finished && job.pid !== undefined ? { pid: job.pid } : {}) });
    }
    return { live, finished: this.jobs.size - live, retainedChars: this.retained + partials, budgetChars: this.budgetChars, services,
      ...(oldestLiveStartedAt !== undefined ? { oldestLiveStartedAt } : {}), jobs };
  }

  kill(id: string): boolean {
    const entry = this.jobs.get(id);
    if (!entry) throw new Error("no shell " + id);
    if (entry.job.status !== "running" || !entry.child) return false;
    entry.job.status = "killed";
    this.stop(entry);
    return true;
  }

  private stop(entry: ShellEntry): void {
    if (entry.finished || entry.treeTerminationStarted || !entry.child) return;
    clearTimeout(entry.deadline);
    entry.treeTerminationStarted = true;
    entry.terminationPending = this.platform === "win32";
    const termination = this.signalTree(entry.child, "SIGTERM", this.platform);
    if (this.platform !== "win32") {
      // POSIX signaling is synchronous. Start the grace timer immediately so timer-driven callers
      // cannot advance past it before a Promise callback schedules the escalation.
      entry.timer = setTimeout(() => {
        entry.treeKillSent = true;
        void this.signalTree(entry.child!, "SIGKILL", this.platform).then((killed) => {
          if (!killed) {
            entry.job.status = "failed";
            entry.job.error = "could not confirm process-tree termination";
          }
          this.finish(entry);
        });
      }, KILL_GRACE_MS);
      entry.timer.unref?.();
      void termination.then((terminated) => {
        if (!terminated && !entry.finished) {
          entry.job.status = "failed";
          entry.job.error = "could not confirm process-tree termination";
          this.finish(entry);
        }
      });
      this.onChange?.();
      return;
    }
    void termination.then((terminated) => {
      entry.terminationPending = false;
      if (entry.finished) return;
      if (!terminated) {
        entry.job.status = "failed";
        entry.job.error = "could not confirm process-tree termination";
        this.finish(entry);
        return;
      }
      this.finish(entry);
    });
    this.onChange?.();
  }

  /** Forget finished jobs beyond the retention limit (oldest first). A killed job still in its
   * grace period or a draining tree is alive and stays managed until it finishes. */
  private prune(): void {
    let excess = this.jobs.size - MAX_KEPT_SHELLS + 1;
    for (const [id, entry] of this.jobs) {
      if (excess <= 0) return;
      if (!entry.finished) continue;
      this.jobs.delete(id);
      this.retained -= entry.chars;
      this.pending.delete(id);
      excess--;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.pending.clear();
    for (const listener of [...this.listeners]) listener();
    for (const entry of this.jobs.values()) {
      if (entry.finished) continue;
      // Running trees get SIGTERM plus the bounded SIGKILL grace. A draining tree (leader gone,
      // descendants holding pipes) is reclaimed now rather than after its drain timer.
      if (!this.kill(entry.job.id) && !entry.timer) this.finish(entry);
    }
    this.jobs.clear();
    this.retained = 0;
  }
}

type ShellMeta = Omit<ShellJob, "lines">;
/** `12s` / `3m 4s` since `startedAt`, up to `endedAt` once finished. */
export const elapsed = (span: { startedAt: number; endedAt?: number }, now = Date.now()) => {
  const seconds = Math.max(0, Math.round(((span.endedAt ?? now) - span.startedAt) / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
};
export const shellState = (job: ShellMeta | ShellJob) => job.status === "running" ? "running"
  : job.status === "exited" ? `exited ${job.exitCode ?? "?"}${job.complete === false ? " (draining)" : ""}` : job.status === "failed" ? `failed: ${cleanText(job.error ?? "", 60)}` : "killed";
// Services are labelled so a long-lived process reads as intended, not as a forgotten leftover.
export const describe = (job: ShellMeta | ShellJob) => `${job.id} · ${job.name} · ${shellState(job)} · ${elapsed(job)}${job.purpose === "service" ? " · service" : ""}${job.watch ? ` · watch /${job.watch}/${job.matched !== undefined ? " matched" : ""}` : ""}`;
const boundedTail = (lines: readonly string[], limit = MAX_TOOL_OUTPUT_CHARS): string => {
  let size = 0;
  const kept: string[] = [];
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index]!;
    const cost = line.length + (kept.length ? 1 : 0);
    if (size + cost > limit) break;
    kept.push(line);
    size += cost;
  }
  kept.reverse();
  const omitted = lines.length - kept.length;
  return (omitted ? `… ${omitted} earlier line(s) omitted\n` : "") + kept.join("\n");
};

/** A read as tool text: notes for lines the caller will not see, then the bounded lines. */
const readText = (read: ShellRead): string => {
  const notes: string[] = [];
  if (read.missed) notes.push(`… ${read.missed} unread line(s) were trimmed from the log`);
  if (read.skipped) notes.push(`… ${read.skipped} older unread line(s) skipped; raise lines to see more`);
  return [...notes, boundedTail(read.lines)].join("\n");
};

/** The message that wakes the agent when a watched shell matches or ends. */
export function shellEventMessage(event: ShellEvent): string {
  const { job } = event;
  const head = event.kind === "match"
    ? `Background shell ${job.id} (${job.name}) matched /${job.watch}/: ${job.matched}`
    : `Background shell ${job.id} (${job.name}) ${shellState(job)} after ${elapsed(job)}.`;
  const tail = job.lines.slice(-20);
  return head + (tail.length ? `\nLast ${tail.length} line(s):\n` + tail.join("\n") : "") + `\nUse ${SHELL_TOOL} output/kill with id ${job.id} as needed.`;
}

const Parameters = Type.Object({
  action: Type.Unsafe<"start" | "list" | "peek" | "wait" | "output" | "kill">({ type: "string", enum: ["start", "list", "peek", "wait", "output", "kill"] }),
  command: Type.Optional(Type.String({ description: "Shell command to run in the background (start)." })),
  name: Type.Optional(Type.String({ description: "Short label, e.g. \"dev server\"." })),
  watch: Type.Optional(Type.String({ description: "Regex; when a line matches you are woken once, e.g. \"ready on|error\"." })),
  notify: Type.Optional(Type.Boolean({ description: "Wake you when the pattern matches or the process ends (default true)." })),
  purpose: Type.Optional(Type.Union([Type.Literal("task"), Type.Literal("service")], { description: "task is finite and must be checked before claiming completion; service is intentionally long-lived (default with watch)." })),
  id: Type.Optional(Type.String({ description: "Shell id for output/kill/wait/peek, e.g. s1." })),
  ids: Type.Optional(Type.Array(Type.String(), { maxItems: 20, description: "Selected ids for wait/peek. Omit to inspect all jobs or wait for finite tasks only." })),
  timeoutMs: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_RUNTIME_MS, description: "start: stop the process after this runtime in milliseconds. Omit for an uncapped job; distinct from waitMs." })),
  waitMs: Type.Optional(Type.Number({ minimum: 0, maximum: 30000, description: "start: wait up to this long (0–30000ms; default 1500 unless watch or purpose service is set) for the job to exit; returns its exit code and output in one call, or the output so far if still running. wait: bounded event-driven wait (default 1000ms). Esc cancels the wait, not the shell." })),
  lines: Type.Optional(Type.Number({ description: "Line limit for output and start with waitMs (default 40, max 400): the newest unread lines, or the trailing window with all." })),
  all: Type.Optional(Type.Boolean({ description: "output: return the trailing window again instead of only lines new since your last read." }))
});

export function registerShells(pi: ExtensionAPI, shells: () => ShellManager | undefined): void {
  if (typeof (pi as ExtensionAPI & { registerTool?: unknown }).registerTool !== "function") return;
  pi.registerTool({
    name: SHELL_TOOL,
    label: "shell",
    description: "Background jobs: services, watchers and long commands (finite commands under ~2 min belong in bash). Commands use Pi's configured shell: on Windows without Bash, fallback uses PowerShell syntax. timeoutMs stops a job; waitMs only bounds the wait. start waits up to 1.5 s by default (set waitMs, ≤30s, for longer) and returns exit code and output together when the job ends; with watch or purpose: service it returns at once. output returns only new lines (all: true for the trailing window). peek/list show status, wait blocks boundedly on chosen jobs, kill signals the POSIX group or attempts Windows tree termination while the leader exists. Completion notices arrive at the next safe turn boundary and cannot interrupt a response; with no other work, call wait. Results already read are not replayed. Set watch to a regex for the line you wait for (e.g. \"listening|ready|error\"); mark never-ending jobs purpose: service and never wait on them; kill shells you no longer need.",
    promptSnippet: "Services, watchers and long jobs in the background.",
    promptGuidelines: [
      "Use bash for finite commands under ~2 min; jar_shell for services, watchers or long jobs (short but uncertain: start with waitMs). Don't poll; wait on explicit ids before the final summary. Never claim a check passed without its exit code."
    ],
    parameters: Parameters,
    async execute(_id, params, signal, _update, ctx) {
      const manager = shells();
      const reply = (text: string) => ({ content: [{ type: "text" as const, text: text.slice(0, MAX_TOOL_OUTPUT_CHARS) }], details: {
        jobs: (manager?.summaries() ?? []).map((job) => ({ id: job.id, name: job.name, status: job.status, purpose: job.purpose, complete: job.complete, pid: job.pid, exitCode: job.exitCode })),
        pendingNotifications: manager?.pendingNotifications() ?? 0
      } });
      if (!manager) return reply("Background shells are unavailable before a Pi session starts.");
      try {
        switch (params.action) {
          case "start": {
            // Validate before spawning: failing after the spawn would hide the running job's id.
            // Services and watch-pattern jobs are expected to keep running, so they return at once unless asked to wait.
            const waitsByDefault = !params.watch && params.purpose !== "service";
            const requestedWait = params.waitMs ?? (waitsByDefault ? QUICK_START_WAIT_MS : undefined);
            const waitMs = requestedWait === undefined ? undefined : Math.max(0, Math.min(30_000, requestedWait));
            if (waitMs !== undefined && !Number.isFinite(waitMs)) return reply("start failed: waitMs must be a number of milliseconds.");
            if (signal?.aborted) return reply("Start cancelled before spawning.");
            const shellPath = typeof pi.getSettings === "function" ? pi.getSettings().shellPath : undefined;
            const job = manager.start({ command: params.command ?? "", cwd: ctx.cwd, ...(shellPath ? { shellPath } : {}), ...(params.timeoutMs === undefined ? {} : { timeoutMs: params.timeoutMs }), ...(params.name ? { name: params.name } : {}), ...(params.watch ? { watch: params.watch } : {}),
              ...(params.notify !== undefined ? { notify: params.notify } : {}), ...(params.purpose ? { purpose: params.purpose } : {}) });
            const started = `Started ${describe(job)} (pid ${job.pid ?? "?"}).`;
            const later = job.notify ? "Completion reaches the model at the next safe turn boundary (or wakes it when idle). If no other useful work remains, use wait now." : "Notifications are off; check it with output.";
            if (job.complete) { manager.acknowledge([job.id]); return reply(describe(job)); }
            if (waitMs === undefined) return reply(`${started} ${later}`);
            let completed: boolean;
            try { completed = await manager.wait([job.id], waitMs, signal); }
            catch (error) {
              // Esc ends the wait, never the job; the caller still needs its id.
              if (!signal?.aborted) throw error;
              return reply(`${started} Wait cancelled; the job keeps running. ${later}`);
            }
            const read = manager.read(job.id, params.lines ?? 40);
            const output = read.lines.length || read.missed ? "\n" + readText(read) : " (no output)";
            // These lines and (when finished) the exit code are surfaced now: a later completion
            // notification would only repeat them.
            manager.acknowledge([job.id]);
            if (!completed) return reply(`${started} Still running after ${waitMs}ms. ${later}${output}`);
            return reply(describe(manager.summaries().find(summary => summary.id === job.id) ?? job) + output);
          }
          case "output": {
            if (!params.id) return reply("output needs an id.");
            const { id } = params;
            const read = manager.read(id, params.lines ?? 40, params.all === true);
            manager.acknowledge([id]);
            const head = describe(manager.summaries().find(summary => summary.id === id)!);
            if (read.lines.length || read.missed) return reply(`${head}\n${readText(read)}`);
            return reply(`${head} · ${params.all ? "no output" : "no new output; all: true repeats the last lines"}`);
          }
          case "kill":
            if (!params.id) return reply("kill needs an id.");
            return reply(manager.kill(params.id) ? `Stopping ${params.id}.` : `${params.id} is not running.`);
          case "wait": {
            const ids = params.ids ?? (params.id ? [params.id] : manager.summaries().filter(job => job.purpose !== "service").map(job => job.id));
            const completed = await manager.wait(ids, params.waitMs ?? 1000, signal);
            const jobs = manager.summaries().filter(job => ids.includes(job.id));
            manager.acknowledge(ids);
            return reply((completed ? "Selected jobs completed." : "Wait timed out; jobs still pending. Do not claim they passed.") + (jobs.length ? "\n" + jobs.map(describe).join("\n") : " No finite tasks selected."));
          }
          default: {
            const ids = params.ids ?? (params.id ? [params.id] : undefined);
            const jobs = manager.summaries().filter(job => !ids || ids.includes(job.id));
            if (ids?.some(id => !jobs.some(job => job.id === id))) return reply("Unknown shell id in selection.");
            manager.acknowledge(jobs.map(job => job.id));
            return reply(jobs.length ? jobs.map(describe).join("\n") : "No background shells.");
          }
        }
      } catch (error) {
        return reply(`${params.action} failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
    renderCall(args, theme) {
      let text = theme.fg("toolTitle", theme.bold("shell")) + " " + theme.fg("accent", args.action);
      if (args.command) text += " " + theme.fg("muted", cleanText(args.command, 80));
      if (args.id) text += " " + theme.fg("muted", args.id);
      if (args.watch) text += theme.fg("dim", ` watch /${cleanText(args.watch, 40)}/`);
      return new Text(text, 0, 0);
    },
    renderResult(result, { expanded }, theme) {
      const text = result.content.find((part) => part.type === "text")?.text ?? "";
      if (expanded) {
        const lines = text.split("\n");
        return new Text(lines.map((line, index) => theme.fg(index ? "muted" : "accent", safeLine(line))).join("\n"), 0, 0);
      }
      // Historical shell cards are rebuilt on resume. Split only enough text to draw the collapsed
      // card instead of counting every stored output line.
      const sample = text.split("\n", 7);
      const more = sample.length > 6;
      const shown = sample.slice(0, 6);
      return new Text(shown.map((line, index) => theme.fg(index ? "muted" : "accent", safeLine(line))).join("\n")
        + (more ? "\n" + theme.fg("dim", "… more lines (expand)") : ""), 0, 0);
    }
  });
}
