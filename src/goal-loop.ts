import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { MAX_GOAL_LENGTH, validCheck, type Goal, type GoalStore } from "./goals.ts";
import { goalCandidate, verifyGoalCheck } from "./goal-verify.ts";
import { cleanText } from "./status.ts";
import type { ModelRoleManager } from "./model-roles.ts";
import { isSafePlanCommand } from "./plan-utils.ts";
import type { Todo, TodoStore } from "./tasks.ts";
import { setToolActive } from "./tool-activation.ts";
import { projectWorkflowMessages } from "./workflow-context.ts";

export const GOAL_TOOL = "jar_goal";
export const DEFAULT_GOAL_ROUNDS = 8;
const CONTEXT_TYPE = "pi-jar.goal-context";
const CONTINUATION_TYPE = "pi-jar.goal-continuation";
const STATUS_TYPE = "pi-jar.goal-status";
const WRITE_TOOLS = new Set(["write", "edit"]);
/** Open tasks listed in each continuation; the rest is one jar_todo call away. */
const AUDIT_TOOLS = new Set(["read", "grep", "find", "ls", "jar_ask", GOAL_TOOL]);
const APPROVAL_TIMEOUT_MS = 5 * 60_000;
const VERIFY_BATCH_TIMEOUT_MS = 3 * 60_000;

export interface GoalLoopOptions {
  goals: () => GoalStore | undefined;
  todos: () => TodoStore | undefined;
  roles: ModelRoleManager;
  planActive: () => boolean;
  maxRounds?: () => number;
  /** Resolve a retained agent by key/name without coupling goal mode to the delegate registry. */
  subagentMode?: (agent: string) => string | undefined;
  changed?: (ctx: ExtensionContext) => void;
  completed?: (ctx: ExtensionContext, goal: Goal) => void;
  candidate?: typeof goalCandidate;
  verifyCheck?: typeof verifyGoalCheck;
}

const scopeLines = (goal: Goal) => goal.requirements?.map((item) =>
  `[${item.evidence ? "verified" : item.ready ? "ready" : "open"}] ${item.id} ${item.text}${item.check ? " (approved check)" : " (no approved check)"}${item.evidence ? " receipt " + item.evidence.id + " @ " + item.evidence.commit : ""}`
).join("\n") ?? "(scope not yet restored)";

const readyForAudit = (goal: Goal) => !!goal.requirements?.length && goal.requirements.every((item) => item.ready);
const missingChecks = (goal: Goal) => goal.requirements?.filter((item) => !item.check).map((item) => item.id) ?? [];
const checkUsage = (id = "R1") => `/goal check-resume ${id} ["command","arg"]`;
const approvalNeeded = (ids: readonly string[]) =>
  `No approved verification command for ${ids.join(", ")}. Use ${checkUsage(ids[0])} with the exact command arguments you reviewed. This resumes when the last missing check is approved. Plain chat never approves commands.`;

/** One-line goal progress for the footer and welcome card. */
export function goalProgress(goal: Goal | undefined, _todos: readonly Todo[], maxRounds = DEFAULT_GOAL_ROUNDS): string | undefined {
  if (!goal) return undefined;
  const parts = [cleanText(goal.text, 72)];
  if (goal.requirements) parts.push(`${goal.requirements.filter((item) => item.evidence).length}/${goal.requirements.length} verified`);
  if (goal.status === "active" && goal.rounds) parts.push(`round ${goal.rounds}/${maxRounds}`);
  if (goal.status === "active" && goal.phase === "audit") parts.push("auditing");
  if (goal.status === "paused") parts.push("paused" + (goal.reason ? ` (${goal.reason})` : ""));
  if (goal.status === "complete") parts.push("✓ complete");
  return parts.join(" · ");
}

/**
 * The implementor works against a pinned requirement set; the audit uses independently
 * produced check receipts. Session-local jar_todo is not completion authority.
 */
export class GoalLoop {
  private readonly pi: ExtensionAPI;
  private readonly options: GoalLoopOptions;
  private prompting = 0;
  private queuedAt: number | undefined;
  private boundaryContinuation = false;
  private goalTurn = false;
  private verifying = false;
  private requestingCheck = false;
  private auditTurn = false;
  private failedPersistence = false;
  private roleLabel: string | undefined;
  private restoreRole: (() => Promise<void>) | undefined;
  private roleInUse: "implement" | "advisor" | undefined;
  /** Once jar_goal has been offered in a session it stays: every toggle rewrites the cached prompt. */
  private goalToolOffered = false;

  constructor(pi: ExtensionAPI, options: GoalLoopOptions) {
    this.pi = pi;
    this.options = options;
  }

  ownsCurrentTurn(): boolean { return this.goalTurn; }

  maxRounds(): number { return Math.max(1, Math.floor(this.options.maxRounds?.() ?? DEFAULT_GOAL_ROUNDS)); }
  private tasks(): Todo[] { return this.options.todos()?.all() ?? []; }
  private goal(): Goal | undefined { return this.options.goals()?.current(); }
  progress(): string | undefined {
    const label = goalProgress(this.goal(), this.tasks(), this.maxRounds());
    return label && this.roleLabel ? label + " · " + this.roleLabel : label;
  }

  /** Pause automation (for example when plan mode starts). */
  pause(ctx: ExtensionContext | undefined, reason: string, next = "/goal resume"): void {
    const store = this.options.goals();
    if (!store?.isActive()) return;
    if (!store.setStatus("paused", { reason })) { this.failClosed(ctx); return; }
    if (ctx) { ctx.ui.notify(["◎ Goal paused", reason, next].filter(Boolean).join(" · "), "info"); this.options.changed?.(ctx); }
  }

  /** Keep local display and the redacted Companion event independent; neither starts a model turn. */
  private report(ctx: ExtensionContext, message: string, remote = message): void {
    try { this.pi.sendMessage({ customType: STATUS_TYPE, content: message, display: true, details: { remote } }, { triggerTurn: false }); }
    catch {
      try { ctx.ui.notify(message, "info"); } catch { /* display may be unavailable headlessly */ }
    }
    // Pi does not dispatch extension message_end for display-only custom messages.
    // Only the caller's remote-safe text crosses the sibling extension boundary.
    try { this.pi.events?.emit("companion:goal-status", { text: remote }); }
    catch { /* Companion is optional; delivery cannot affect goal state */ }
  }

  private resume(ctx: ExtensionContext, store: GoalStore): void {
    const goal = store.current();
    if (!goal || (goal.status !== "paused" && goal.status !== "active")) {
      this.report(ctx, goal ? "Goal is " + goal.status : "No goal to resume");
      return;
    }
    if (!this.canDispatch(ctx)) {
      this.report(ctx, "Goal cannot resume while Pi is busy, plan mode is open, or goal state failed to save.");
      return;
    }
    const missing = missingChecks(goal);
    if (goal.phase === "audit" && readyForAudit(goal) && missing.length) {
      this.report(ctx, approvalNeeded(missing));
      return;
    }
    if (!store.resume()) { this.failClosed(ctx); return; }
    this.options.changed?.(ctx);
    this.dispatch(ctx, `[PI-JAR GOAL ${goal.id}] Resume work on the active goal: ` + goal.text);
  }

  private failClosed(ctx: ExtensionContext | undefined): void {
    this.failedPersistence = true;
    ctx?.ui.notify("Goal stopped locally: could not persist its state. Reopen the session and inspect /goal status before resuming.", "error");
  }

  private canDispatch(ctx: ExtensionContext): boolean {
    if (this.verifying || this.requestingCheck || this.failedPersistence || this.options.planActive() || !ctx.isIdle() || ctx.hasPendingMessages()) return false;
    // Pi's dispatch API returns void. Recover an idle claim that never started,
    // while consecutive manual resume commands remain single-flight.
    if (this.queuedAt !== undefined && Date.now() - this.queuedAt < 5000) return false;
    this.queuedAt = undefined;
    return true;
  }

  private dispatch(ctx: ExtensionContext, text: string): boolean {
    this.queuedAt = Date.now();
    // A machine continuation is not a new user prompt and cannot be consumed
    // by another extension's human input hook.
    try {
      this.pi.sendMessage({ customType: CONTINUATION_TYPE, content: text, display: false }, { triggerTurn: true, deliverAs: "followUp" });
      return true;
    } catch {
      this.queuedAt = undefined;
      this.pause(ctx, "Pi rejected the goal continuation");
      return false;
    }
  }

  private async restore(): Promise<void> {
    const restore = this.restoreRole;
    this.restoreRole = undefined;
    this.roleInUse = undefined;
    if (restore) await restore();
  }

  /** Run goal rounds on their role: `implement` while building, `advisor` for the audit. */
  private async useRole(role: "implement" | "advisor", ctx: ExtensionContext): Promise<void> {
    if (this.roleInUse === role) return;
    await this.restore();
    const result = await this.options.roles.activateTemporaryWithResult(role, ctx);
    this.restoreRole = result.restore;
    this.roleInUse = role;
    const actual = [result.provider, result.model].filter(Boolean).join("/") || "no active model";
    const routing = result.outcome === "unavailable" ? "configured route unavailable"
      : result.outcome === "inherited" ? "inherited" : result.fallbackIndex !== undefined && result.fallbackIndex > 0 ? "fallback " + result.fallbackIndex : "configured";
    this.roleLabel = `${role}: ${actual}${result.thinking ? " · " + result.thinking : ""} (${routing})`;
    ctx.ui.notify("Goal " + this.roleLabel, result.outcome === "unavailable" ? "warning" : "info");
  }

  /** Static for the goal's lifetime so the full contract is not resent as dynamic context. */
  private context(goal: Goal): string {
    return [
      "[PI-JAR ACTIVE GOAL " + goal.id + "]",
      goal.text,
      goal.approvedPlan ? "<approved-plan>\n" + goal.approvedPlan + "\n</approved-plan>" : "",
      "The approved requirements in jar_goal get are the source of truth. jar_todo is scratch space only.",
      "Verification needs a clean committed candidate. If the user authorized commits, prepare it before marking the last item ready. If a commit needs permission, ask with jar_ask; do not commit implicitly.",
      "Implement each requirement, then call jar_goal ready with its ID. Ready means candidate for audit, not verified.",
      "Commit the candidate only within user authorization. Do not report success from a dirty checkout.",
      "Audit is read-only. Look for real gaps first. Call jar_goal verify without an ID to run remaining approved checks, or with an ID for a specific check.",
      "If audit finds a gap, call jar_goal gap with the existing requirement ID (optional additional requirement text). It reopens the item for a later implementation turn.",
      "Missing verification approval does not block implementation. Build each open requirement first. In audit, report any actual gaps; never reopen an item just because its check is missing.",
      "If a verifier is missing and you can identify an exact, meaningful command, call jar_goal request_check with its requirement ID, JSON argv and a short rationale. Pi asks the human directly and immediately runs it on approval. Never infer approval from chat, use a trivial verifier, or put secrets in arguments. If no verifier exists, explain the evidence still needed; don't invent a command.",
      "Pi closes the goal automatically only when all actual receipts match the current clean commit. Use jar_ask for other real user decisions; block only when you cannot continue without the user."
    ].filter(Boolean).join("\n");
  }

  private nextMessage(goal: Goal, round: number, audit: boolean): string {
    return [
      `[PI-JAR GOAL ${goal.id} · ${audit ? "audit" : "implement"} · round ${round}/${this.maxRounds()}]`,
      audit ? "Inspect the goal without changing files. Use jar_goal gap for real gaps, verify without an ID for approved checks, or request_check to ask approval for an exact missing verifier. Pi will complete the goal from receipts, not from prose."
        : "Continue until each open requirement is implemented. Prepare a clean commit only if authorized; otherwise report the blocker. Then call jar_goal ready for each implemented item.",
      "Use jar_goal get for the complete requirement list."
    ].join("\n");
  }

  private async complete(ctx: ExtensionContext, receiptIds: readonly string[], signal?: AbortSignal): Promise<string | undefined> {
    const store = this.options.goals();
    const goal = store?.current();
    if (this.failedPersistence || !store || !goal || goal.status !== "active" || goal.phase !== "audit") return "No active audit.";
    const expected = goal.requirements?.map((item) => item.ready ? item.evidence?.id : undefined);
    if (!expected?.length || expected.some((id) => !id) || new Set(receiptIds).size !== expected.length || receiptIds.length !== expected.length
      || expected.some((id) => !receiptIds.includes(id!))) return "Completion needs all current requirement verification receipt IDs, not a free-text report.";
    const commit = await (this.options.candidate ?? goalCandidate)(ctx.cwd, signal);
    const after = store.current();
    if (!commit || signal?.aborted || JSON.stringify(after) !== JSON.stringify(goal) || goal.requirements!.some((item) => item.evidence!.commit !== commit)) {
      return "The current clean commit or requirement scope differs from the verified candidate. Re-run approved checks.";
    }
    const evidence = "Verified commit " + commit + "; " + expected.length + " approved requirement check(s).";
    if (!store.setStatus("complete", { evidence })) { this.failClosed(ctx); return "Could not persist goal completion."; }
    ctx.ui.notify("◎ Goal complete · " + cleanText(goal.text, 72), "info");
    this.options.changed?.(ctx);
    this.options.completed?.(ctx, { ...goal, status: "complete", evidence });
    return undefined;
  }

  private async verify(ctx: ExtensionContext, requirement: string, signal?: AbortSignal, expectedCommit?: string): Promise<{ ok: boolean; message: string }> {
    const store = this.options.goals();
    const goal = store?.current();
    const item = goal?.requirements?.find((entry) => entry.id === requirement);
    if (this.failedPersistence || this.verifying || !store || !goal || goal.status !== "active" || goal.phase !== "audit" || !item?.ready) {
      return { ok: false, message: "Verification needs an active audit and a ready requirement." };
    }
    if (!item.check) return { ok: false, message: "No approved check for " + requirement + ". " + approvalNeeded([requirement]) };
    if (item.evidence && !store.invalidate(goal.id, requirement)) { this.failClosed(ctx); return { ok: false, message: "Could not invalidate the previous receipt." }; }
    const attempt = store.current();
    this.verifying = true;
    try {
      const result = await (this.options.verifyCheck ?? verifyGoalCheck)(ctx.cwd, item.check, signal, expectedCommit);
      if (!result.commit || signal?.aborted) {
        if (!signal?.aborted && JSON.stringify(store.current()) === JSON.stringify(attempt)) {
          if (result.kind === "check") {
            if (!store.gap(requirement)) this.failClosed(ctx);
          } else {
            this.pause(ctx, result.error ?? "verification infrastructure failed");
          }
        }
        return { ok: false, message: result.error ?? "Verification did not finish." };
      }
      const after = store.current();
      if (JSON.stringify(after) !== JSON.stringify(attempt)) return { ok: false, message: "Goal changed while verification was running." };
      if (expectedCommit && result.commit !== expectedCommit) return { ok: false, message: "Candidate changed; no receipt was saved." };
      const receipt = { id: randomUUID(), commit: result.commit, command: JSON.stringify(item.check) };
      if (!store.verify(goal.id, requirement, receipt)) { this.failClosed(ctx); return { ok: false, message: "Could not persist the verification receipt." }; }
      this.options.changed?.(ctx);
      return { ok: true, message: requirement + " passed on " + receipt.commit + "; receipt " + receipt.id };
    } catch (error) {
      const message = "Verification infrastructure failed: " + cleanText(String(error), 360);
      if (!signal?.aborted && JSON.stringify(store.current()) === JSON.stringify(attempt)) this.pause(ctx, message);
      return { ok: false, message };
    } finally { this.verifying = false; }
  }

  /** Request exact human approval inside Pi's cancellable UI, never from chat text. */
  private async requestCheck(ctx: ExtensionContext, requirement: string, argv: unknown, why: string | undefined, signal?: AbortSignal): Promise<{ ok: boolean; message: string; stop?: boolean }> {
    const store = this.options.goals();
    const goal = store?.current();
    const item = goal?.requirements?.find(entry => entry.id === requirement);
    if (this.failedPersistence || this.requestingCheck || this.verifying || this.options.planActive()
      || !store || goal?.status !== "active" || goal.phase !== "audit" || !readyForAudit(goal) || !item) {
      return { ok: false, message: "Check approval needs an active audit with every requirement ready and no other check running." };
    }
    if (item.check) return { ok: false, message: `${requirement} already has an approved check; use jar_goal verify.` };
    if (!validCheck(argv)) return { ok: false, message: "Provide the exact executable and arguments as an argv array, without secrets." };
    if (!ctx.hasUI) return { ok: false, message: approvalNeeded([requirement]) };
    if (process.platform === "win32") {
      return { ok: false, message: "The goal verifier requires a POSIX host. No command was approved or run." };
    }
    if (signal?.aborted) return { ok: false, message: "Approval interrupted." };

    this.requestingCheck = true;
    const snapshot = JSON.stringify(goal);
    const branch = ctx.sessionManager?.getLeafId?.();
    const stillCurrent = () => !signal?.aborted && !this.failedPersistence && !this.options.planActive()
      && this.options.goals() === store && ctx.sessionManager?.getLeafId?.() === branch && JSON.stringify(store.current()) === snapshot;
    try {
      const candidate = this.options.candidate ?? goalCandidate;
      const commit = await candidate(ctx.cwd, signal);
      if (!stillCurrent()) return { ok: false, message: "Goal changed before approval. Nothing was run." };
      if (!commit) {
        // A dirty candidate is a concrete implementation gap. Never run or ask to
        // approve an exact check for a candidate that cannot be bound.
        if (!store.gap(requirement)) this.failClosed(ctx);
        return { ok: false, message: "An exact clean, committed candidate is required. Return to implementation and ask with jar_ask if commit permission is needed." };
      }
      const approved = await ctx.ui.confirm(
        `Approve verification for ${requirement}?`,
        [`Exact command arguments: ${JSON.stringify(argv)}`, `Candidate: ${commit}`,
          why ? "Purpose: " + cleanText(why, 220) : undefined,
          "This runs in a detached Git worktree, not an OS sandbox. Approve only a command you trust."].filter(Boolean).join("\n"),
        { signal, timeout: APPROVAL_TIMEOUT_MS }
      );
      if (!stillCurrent()) return { ok: false, message: "Approval expired, was interrupted, or the goal changed. Nothing was run." };
      if (approved !== true) {
        this.pause(ctx, `Verification not approved for ${requirement}`, "");
        if (!this.failedPersistence) this.report(ctx, `No check ran. ${approvalNeeded([requirement])}`);
        return { ok: false, message: "Verification was not approved. The goal remains paused; no check ran.", stop: true };
      }
      if (await candidate(ctx.cwd, signal) !== commit || !stillCurrent()) {
        return { ok: false, message: "Candidate or goal changed during approval. Nothing was run; request fresh approval." };
      }
      if (!store.approveCheck(requirement, argv)) {
        this.failClosed(ctx);
        return { ok: false, message: "Could not persist approval. No check ran.", stop: true };
      }
      // No further model action is needed between the approval and verification.
      return await this.verify(ctx, requirement, signal, commit);
    } catch {
      if (stillCurrent()) this.pause(ctx, "could not request verification approval");
      return { ok: false, message: "Verification approval could not be completed.", stop: true };
    } finally { this.requestingCheck = false; }
  }

  private async verifyRemaining(ctx: ExtensionContext, signal?: AbortSignal): Promise<{ ok: boolean; message: string }> {
    const goal = this.goal();
    if (goal?.status !== "active" || goal.phase !== "audit" || !readyForAudit(goal) || this.requestingCheck || this.verifying) {
      return { ok: false, message: "Verification needs an active audit with every requirement ready and no other check running." };
    }
    if (!goal.requirements?.some(item => item.check)) return { ok: false, message: approvalNeeded(missingChecks(goal)) };
    const deadline = AbortSignal.timeout(VERIFY_BATCH_TIMEOUT_MS);
    const batch = signal ? AbortSignal.any([signal, deadline]) : deadline;
    let commit: string | undefined;
    try { commit = await (this.options.candidate ?? goalCandidate)(ctx.cwd, batch); }
    catch { /* A candidate that cannot be inspected cannot be verified. */ }
    if (!commit || batch.aborted) {
      if (!batch.aborted && JSON.stringify(this.goal()) === JSON.stringify(goal)) this.pause(ctx, "verification needs a clean, committed candidate");
      return { ok: false, message: "Verification needs a clean, committed candidate." };
    }
    let count = 0;
    for (const item of goal.requirements ?? []) {
      if (!item.check || item.evidence?.commit === commit) continue;
      if (batch.aborted || this.goal()?.id !== goal.id || JSON.stringify(this.goal()?.requirements?.find(entry => entry.id === item.id)?.check) !== JSON.stringify(item.check)) {
        return { ok: false, message: "Verification stopped or its scope changed." };
      }
      const result = await this.verify(ctx, item.id, batch, commit);
      if (!result.ok) {
        if (deadline.aborted && !signal?.aborted) this.pause(ctx, "verification batch reached its time limit");
        return result;
      }
      count++;
    }
    const missing = missingChecks(goal);
    return { ok: !missing.length, message: `${count} new check receipt(s).` + (missing.length ? " " + approvalNeeded(missing) : "") };
  }

  /** Set a goal and kick off the implementor. A reviewed plan supplies its own immutable scope. */
  async start(ctx: ExtensionContext, text: string, scope?: readonly string[], approvedPlan?: string): Promise<boolean> {
    const store = this.options.goals();
    if (!store) { ctx.ui.notify("Goal state is unavailable before the session starts", "warning"); return false; }
    if (!this.canDispatch(ctx)) { ctx.ui.notify("Goal not started: finish the current turn or leave plan mode first.", "warning"); return false; }
    if (text.length > MAX_GOAL_LENGTH) { ctx.ui.notify(`Goal exceeds ${MAX_GOAL_LENGTH} characters; nothing was saved.`, "warning"); return false; }
    if (!store.set(text, scope, approvedPlan)) { ctx.ui.notify("Could not save a valid goal and requirement scope. Nothing was started.", "error"); return false; }
    const goal = store.current()!;
    this.options.changed?.(ctx);
    ctx.ui.notify("◎ Goal active · " + cleanText(goal.text, 72), "info");
    return this.dispatch(ctx, `[PI-JAR GOAL ${goal.id}] Work toward the active goal: ` + goal.text);
  }

  /** Ask for a goal in the TUI editor (welcome action). */
  async prompt(ctx: ExtensionContext): Promise<void> {
    if (!ctx.hasUI || ctx.mode !== "tui") return;
    const current = this.options.goals()?.text();
    const edited = (await ctx.ui.editor(current ? "◎ Replace goal" : "◎ New goal", current ?? ""))?.trim();
    if (edited && edited !== current) await this.start(ctx, edited);
  }

  register(): void {
    const progress = () => this.progress();
    this.pi.registerTool?.({
      name: GOAL_TOOL,
      label: "goal",
      description: "Inspect or advance the active goal. The scoped requirements cannot be deleted or replaced by jar_todo.",
      promptSnippet: "Use jar_goal get for scope, ready during implementation, and verify or request_check during read-only audit. Pi closes the goal from real receipts.",
      parameters: Type.Object({
        action: Type.Unsafe<"get" | "ready" | "gap" | "verify" | "request_check" | "complete" | "block">({ type: "string", enum: ["get", "ready", "gap", "verify", "request_check", "complete", "block"] }),
        requirement: Type.Optional(Type.String({ description: "Requirement ID from jar_goal get. Omit for verify to run all remaining approved checks." })),
        argv: Type.Optional(Type.Array(Type.String(), { minItems: 1, maxItems: 20, description: "Exact executable and arguments for request_check. A native Pi approval is still required." })),
        text: Type.Optional(Type.String({ description: "Optional additional requirement discovered during audit; the original remains open." })),
        receipts: Type.Optional(Type.Array(Type.String(), { maxItems: 50, description: "Every current tool-issued verification receipt ID." })),
        reason: Type.Optional(Type.String({ description: "For block: what you need from the user. For request_check: why the check proves the requirement." }))
      }),
      execute: async (_id, params, signal, _update, ctx) => {
        const store = this.options.goals();
        const goal = store?.current();
        const result = (ok: boolean, message: string, terminate = false) =>
          ({ content: [{ type: "text" as const, text: message }], details: { action: params.action, ok }, ...(terminate ? { terminate: true } : {}) });
        if (params.action === "get") {
          return result(!!goal, goal ? [
            "Goal: " + goal.text, `Status: ${goal.status} · phase ${goal.phase} · round ${goal.rounds}/${this.maxRounds()}`,
            this.roleLabel ?? "", goal.reason ? "Pause reason: " + goal.reason : "", scopeLines(goal)
          ].filter(Boolean).join("\n") : "No goal is set.");
        }
        if (this.failedPersistence) return result(false, "Goal state did not save. Reopen the session and inspect /goal status.");
        if (!store || !goal) return result(false, "No goal is set.");
        if (goal.status === "paused") {
          const missing = missingChecks(goal);
          const next = goal.phase === "audit" && readyForAudit(goal) && missing.length
            ? approvalNeeded(missing) : "The owner can use /goal resume when ready.";
          return result(false, ["The goal is paused and read-only.", goal.reason, next].filter(Boolean).join(" "));
        }
        if (goal.status !== "active") return result(false, "The goal is " + goal.status + ".");
        if (params.action === "complete") {
          const error = await this.complete(ctx, params.receipts ?? [], signal);
          return result(!error, error ?? "Goal marked complete.", !error);
        }
        if (params.action === "request_check") {
          const requested = await this.requestCheck(ctx, params.requirement ?? "", params.argv, params.reason, signal);
          return result(requested.ok, requested.message, requested.stop);
        }
        if (params.action === "verify") {
          if (this.requestingCheck) return result(false, "Wait for the current Pi approval to finish.");
          const verified = params.requirement ? await this.verify(ctx, params.requirement, signal) : await this.verifyRemaining(ctx, signal);
          return result(verified.ok, verified.message);
        }
        if (params.action === "ready" || params.action === "gap") {
          const item = goal.requirements?.find((item) => item.id === params.requirement);
          const expectedPhase = params.action === "ready" ? "implement" : "audit";
          if (!item || goal.phase !== expectedPhase) return result(false, "This action requires a known requirement in the " + expectedPhase + " phase.");
          const changed = params.action === "ready" ? store.ready(item.id) : store.gap(item.id, params.text);
          if (changed) this.options.changed?.(ctx);
          return result(changed, changed ? item.id + (params.action === "ready" ? " is ready for audit, not verified." : " is open; source edits remain blocked until the next implementation round.") : "Requirement scope was not updated.");
        }
        const reason = cleanText(params.reason ?? "", 240) || "needs user input";
        this.pause(ctx, reason);
        const paused = store.current()?.status === "paused";
        return result(paused, paused ? "Goal paused: " + reason : "Could not persist the pause.", true);
      },
      renderCall(args, theme) { return new Text(theme.fg("toolTitle", theme.bold("goal")) + " " + theme.fg("accent", String(args.action)), 0, 0); },
      renderResult(result, _options, theme) {
        const details = result.details as { action?: string; ok?: boolean } | undefined;
        const label = details?.action === "complete" ? (details.ok ? "◎ goal complete" : "not complete yet") : details?.action === "block" ? (details.ok ? "goal paused for you" : "goal not changed") : progress() ?? "no goal";
        return new Text(theme.fg(details?.ok === false ? "warning" : "success", label), 0, 0);
      }
    });

    this.pi.registerCommand("goal", {
      description: "Scoped goal mode: /goal <outcome>, pause, resume, clear, status, check R1 [argv], check-resume R1 [argv]",
      handler: async (args, ctx) => {
        const store = this.options.goals();
        if (!store) { ctx.ui.notify("Goal state is unavailable before the session starts", "warning"); return; }
        const raw = args.trim();
        const verb = raw.toLowerCase();
        if (/^(?:clear|off|none|drop)$/.test(verb)) {
          if (!this.canDispatch(ctx)) { ctx.ui.notify("Wait for the goal to settle before clearing it.", "warning"); return; }
          await this.restore();
          if (store.clear()) { this.options.changed?.(ctx); ctx.ui.notify("Goal cleared", "info"); }
          return;
        }
        if (verb === "pause") { this.pause(ctx, "paused by you"); return; }
        const check = /^(check(?:-resume)?)\s+(R\d+)\s+([\s\S]+)$/i.exec(raw);
        if (check) {
          if (!this.canDispatch(ctx)) { this.report(ctx, "Wait for the goal to settle before approving a check."); return; }
          let argv: unknown;
          try { argv = JSON.parse(check[3]!); } catch { /* report below */ }
          const requirement = check[2]!.toUpperCase();
          if (!validCheck(argv)) { this.report(ctx, 'Use ' + checkUsage() + ' with real arguments and no secrets.'); return; }
          if (!store.approveCheck(requirement, argv)) { this.report(ctx, "Could not record the check for that goal requirement."); return; }
          const andResume = check[1]!.toLowerCase() === "check-resume";
          this.report(ctx, `Check approved for ${requirement}. It runs in a detached Git worktree, not an OS sandbox.`
            + (andResume ? "" : " Use /goal resume when ready."));
          if (andResume) this.resume(ctx, store);
          else this.options.changed?.(ctx);
          return;
        }
        if (/^check(?:-resume)?(?:\s|$)/.test(verb)) {
          this.report(ctx, 'Use ' + checkUsage() + ' with real arguments and no secrets.'); return;
        }
        if (verb === "resume") { this.resume(ctx, store); return; }
        if (!raw || verb === "status") {
          if (!raw && !store.text() && ctx.hasUI && ctx.mode === "tui") {
            const edited = (await ctx.ui.editor("◎ New goal", ""))?.trim();
            if (edited) await this.start(ctx, edited);
            return;
          }
          const goal = store.current();
          const missing = goal && goal.status === "paused" && goal.phase === "audit" && readyForAudit(goal) ? missingChecks(goal) : [];
          this.report(ctx, goal ? [goal.text, this.progress(), scopeLines(goal), missing.length ? approvalNeeded(missing) : undefined,
            this.failedPersistence ? "State save failed; reopen this session." : undefined].filter(Boolean).join("\n") : "No goal. Use /goal <outcome>.",
            goal ? [`Goal ${goal.status} · phase ${goal.phase} · round ${goal.rounds}/${this.maxRounds()}`,
              missing.length ? approvalNeeded(missing) : undefined,
              this.failedPersistence ? "State save failed; reopen this session." : undefined].filter(Boolean).join("\n") : "No goal. Use /goal <outcome>.");
          return;
        }
        await this.start(ctx, raw);
      }
    });

    this.pi.on("session_start", () => { this.goalToolOffered = false; this.queuedAt = undefined; this.boundaryContinuation = false; this.goalTurn = false; this.auditTurn = false; this.roleLabel = undefined; this.failedPersistence = false; });
    this.pi.on("ui_prompt_start", () => { this.prompting++; });
    this.pi.on("ui_prompt_end", () => { this.prompting = Math.max(0, this.prompting - 1); });

    // A real user message starts a fresh budget of automatic rounds.
    this.pi.on("input", (event, ctx) => {
      if (event.source !== "interactive") return;
      const store = this.options.goals();
      const goal = store?.current();
      if (goal?.status === "active" && !store!.setRound(0, goal.phase)) this.failClosed(ctx);
    });

    this.pi.on("tool_call", async (event) => {
      const goal = this.goal();
      if (this.auditTurn || (this.goalTurn && (this.failedPersistence || goal?.status !== "active"))
        || (goal?.status === "active" && (this.failedPersistence || goal.phase === "audit"))) {
        if (!AUDIT_TOOLS.has(event.toolName)) return { block: true, reason: "Goal audit permits only read tools and scoped goal actions; source changes and shell/extension tools are blocked." };
        return;
      }
      if (!goal || goal.status !== "active" || this.options.planActive()) return;
      if (goal.requirements?.some((item) => !item.ready)) return;
      const input = event.input && typeof event.input === "object" ? event.input as Record<string, unknown> : {};
      const unsafeCommand = !(typeof input.command === "string" && isSafePlanCommand(input.command));
      const delegatedWrite = event.toolName === "jar_delegate" && (input.write === true || input.mode === "worktree"
        || (Array.isArray(input.tasks) && input.tasks.some((task) => !!task && typeof task === "object" && (task as Record<string, unknown>).mode === "worktree")));
      // Stopping a retained worktree agent is its commit-to-parent boundary, so treat it as potentially mutating.
      const delegatedFinalize = event.toolName === "jar_subagent" && input.action === "stop"
        && typeof input.agent === "string" && this.options.subagentMode?.(input.agent) === "worktree";
      const mutating = WRITE_TOOLS.has(event.toolName)
        || (event.toolName === "bash" && unsafeCommand)
        || (event.toolName === "jar_shell" && input.action === "start" && unsafeCommand)
        || delegatedWrite || delegatedFinalize;
      if (!mutating) return;
      return { block: true, reason: "Goal implementation has no open requirement. Wait for audit or open a justified gap there." };
    });

    this.pi.on("before_agent_start", async (_event, ctx) => {
      this.queuedAt = undefined;
      this.boundaryContinuation = false;
      const store = this.options.goals();
      if (store?.isActive() && !store.ensureScope()) this.failClosed(ctx);
      const goal = store?.current();
      this.goalTurn = goal?.status === "active";
      this.auditTurn = this.goalTurn && goal?.phase === "audit";
      // jar_goal is only useful while a goal runs; inactive, it costs no schema or rules tokens. Tools sit
      // at the front of the prompt, so once offered it stays for the session instead of toggling per goal.
      if (goal && goal.status !== "complete") this.goalToolOffered = true;
      setToolActive(this.pi, GOAL_TOOL, this.goalToolOffered);
      if (goal?.status !== "active") return;
      if (goal.status === "active" && !this.options.planActive() && !this.failedPersistence) {
        try { await this.useRole(goal.phase === "audit" ? "advisor" : "implement", ctx); }
        catch { this.pause(ctx, "could not activate the goal role"); return; }
      }
      return { message: { customType: CONTEXT_TYPE, content: this.context(goal), display: false } };
    });

    // Never drop an already-sent goal prompt mid-history while the goal runs: that would re-bill the
    // previous run uncached. Repeated identical context is sent once; a finished goal drops all.
    this.pi.on("context", async (event) => {
      const goal = this.goal();
      const active = goal?.status === "active";
      const belongsToGoal = (message: unknown): boolean => {
        const content = (message as { content?: unknown }).content;
        if (typeof content !== "string" || !goal) return false;
        return content.startsWith(`[PI-JAR ACTIVE GOAL ${goal.id}]`)
          || content.startsWith(`[PI-JAR GOAL ${goal.id}]`)
          || content.startsWith(`[PI-JAR GOAL ${goal.id} ·`);
      };
      const messages = projectWorkflowMessages(event.messages, {
        [CONTEXT_TYPE]: { keep: active, dedupe: true, keepMessage: belongsToGoal },
        [CONTINUATION_TYPE]: { keep: active, keepMessage: belongsToGoal },
        [STATUS_TYPE]: { keep: false }
      });
      if (messages) return { messages };
    });

    // After the advisor's final read-only answer, finish approved verification even
    // if the model forgot to invoke verify. turn_end still has Pi's live abort signal.
    this.pi.on("turn_end", async (event, ctx) => {
      const signal = ctx.signal;
      const goal = this.goal();
      if (!signal || signal.aborted || event.outcome !== "completed" || event.continue
        || event.message.role !== "assistant" || event.message.stopReason !== "stop"
        || !this.auditTurn || goal?.status !== "active" || !readyForAudit(goal)
        || this.options.planActive() || this.failedPersistence || this.requestingCheck || this.verifying
        || !goal.requirements?.some(item => item.check)) return;
      const outcome = await this.verifyRemaining(ctx, signal);
      const after = this.goal();
      if (!signal.aborted && after?.id === goal.id && (!readyForAudit(after) || after.status === "paused")) {
        this.report(ctx, outcome.message, "An approved verification check did not finish successfully. See /goal status.");
      }
    });

    this.pi.on("agent_before_settle", async (event, ctx) => {
      const store = this.options.goals();
      const goal = store?.current();
      if (!store || !goal || goal.status !== "active" || this.options.planActive() || this.failedPersistence) return;
      if (event.outcome !== "completed") {
        this.pause(ctx, event.outcome === "aborted" ? "interrupted" : "turn failed");
        return;
      }
      if (event.continue || this.prompting) return;
      const audit = readyForAudit(goal);
      const missing = missingChecks(goal);
      if (audit && goal.phase === "audit" && !missing.length) {
        const receipts = goal.requirements!.flatMap(item => item.evidence ? [item.evidence.id] : []);
        if (receipts.length === goal.requirements!.length) {
          const error = await this.complete(ctx, receipts, ctx.signal);
          if (!error) {
            this.report(ctx, `Goal complete: ${receipts.length} approved check receipt(s) on the same clean commit.`);
            return;
          }
          if (this.failedPersistence || ctx.signal?.aborted || JSON.stringify(store.current()) !== JSON.stringify(goal)) return;
        }
      }
      // Give audit a read-only turn to find real gaps and run approved checks.
      // If all items are still ready, an approval gap cannot be fixed by more model calls.
      if (audit && goal.phase === "audit" && missing.length) {
        this.pause(ctx, "Awaiting verification approval", "");
        if (!this.failedPersistence) this.report(ctx, approvalNeeded(missing));
        return;
      }
      if (goal.rounds >= this.maxRounds()) { this.pause(ctx, `reached ${this.maxRounds()} automatic rounds`); return; }
      const round = goal.rounds + 1;
      if (!store.setRound(round, audit ? "audit" : "implement")) { this.failClosed(ctx); return; }
      // This latch changes only at native run boundaries, not inside a block/complete/gap tool batch.
      this.auditTurn = audit;
      try { await this.useRole(audit ? "advisor" : "implement", ctx); }
      catch { this.pause(ctx, "could not activate the next goal role"); return; }
      this.options.changed?.(ctx);
      // Pi previews the history before our draft. A normal assistant-final history
      // cannot continue until this user-like custom entry has been applied.
      this.boundaryContinuation = true;
      return {
        entries: [...(event.entries ?? []), { type: "custom_message", customType: CONTINUATION_TYPE, display: false,
          content: this.nextMessage(goal, round, audit) }],
        continue: true
      };
    });

    // A continuation starts another low-level run without before_agent_start.
    this.pi.on("agent_start", () => { this.boundaryContinuation = false; });

    this.pi.on("agent_settled", async (event, ctx) => {
      const hadRole = !!this.restoreRole;
      const continuationRejected = this.boundaryContinuation;
      this.queuedAt = undefined;
      this.boundaryContinuation = false;
      this.goalTurn = false;
      this.auditTurn = false;
      if (event?.aborted) this.pause(ctx, "interrupted");
      else if (continuationRejected) this.pause(ctx, "Pi could not continue after applying the goal reminder");
      if (hadRole) {
        await this.restore();
        this.options.changed?.(ctx);
      }
    });

    this.pi.on("session_shutdown", async () => { this.queuedAt = undefined; this.boundaryContinuation = false; this.goalTurn = false; this.auditTurn = false; await this.restore(); });
  }
}
