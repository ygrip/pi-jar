import { randomUUID } from "node:crypto";
import { cleanText } from "./status.ts";

export const GOAL_ENTRY = "pi-jar.goal";
export type GoalStatus = "active" | "paused" | "complete" | "dropped";
export type GoalPhase = "implement" | "audit";
export const MAX_GOAL_LENGTH = 1024;
export const MAX_REQUIREMENTS = 50;
export interface GoalRequirement { id: string; text: string; ready: boolean; check?: string[]; evidence?: { id: string; commit: string; command: string } }
export interface Goal { id: string; text: string; status: GoalStatus; phase: GoalPhase; rounds: number; requirements?: GoalRequirement[]; approvedPlan?: string; evidence?: string; reason?: string }
export type GoalEvent =
  | { v: 1; op: "set"; text: string }
  | { v: 1; op: "clear" }
  | { v: 2; op: "set"; id: string; text: string }
  | { v: 2; op: "status"; id: string; status: GoalStatus; evidence?: string; reason?: string }
  | { v: 2; op: "round"; id: string; rounds: number; phase: GoalPhase }
  | { v: 3; op: "set"; id: string; text: string; scope: string[]; approvedPlan?: string }
  | { v: 3; op: "scope"; id: string }
  | { v: 3; op: "resume"; id: string }
  | { v: 3; op: "requirement"; id: string; requirement: string }
  | { v: 3; op: "check"; id: string; requirement: string; argv: string[] }
  | { v: 3; op: "invalidate"; id: string; requirement: string }
  | { v: 3; op: "evidence"; id: string; requirement: string; receipt: NonNullable<GoalRequirement["evidence"]> }
  | { v: 3; op: "gap"; id: string; requirement: string; text?: string };

const STATUSES: GoalStatus[] = ["active", "paused", "complete", "dropped"];
const validGoal = (value: unknown): value is string =>
  typeof value === "string" && value.length <= MAX_GOAL_LENGTH && !!value.trim() && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(value);
const validId = (id: unknown): id is string => typeof id === "string" && /^[a-zA-Z0-9-]{1,64}$/.test(id);

const validScope = (scope: unknown): scope is string[] =>
  Array.isArray(scope) && scope.length > 0 && scope.length <= MAX_REQUIREMENTS && scope.every(validGoal)
  && new Set(scope.map((item) => item.trim().toLowerCase())).size === scope.length;
export const validCheck = (argv: unknown): argv is string[] => Array.isArray(argv) && argv.length >= 1 && argv.length <= 20 && argv.every((arg) => typeof arg === "string" && !/[\x00-\x1f\x7f]/.test(arg)) && !!argv[0]?.trim() && JSON.stringify(argv).length <= 800;
const validPlan = (plan: unknown): plan is string => typeof plan === "string" && !!plan.trim() && plan.length <= 65536;
const requirements = (scope: readonly string[]): GoalRequirement[] =>
  scope.map((text, i) => ({ id: "R" + (i + 1), text: text.trim(), ready: false }));

/** Branch-aware, append-only goal lifecycle: set → active ⇄ paused → complete | dropped. */
export class GoalStore {
  private value: Goal | undefined;
  private readonly append: (event: GoalEvent) => void;

  constructor(append: (event: GoalEvent) => void) {
    this.append = append;
  }

  /** The goal on this branch, including a completed one until it is cleared; dropped goals are gone. */
  current(): Goal | undefined {
    return this.value && structuredClone(this.value);
  }

  /** Text of a goal that is still being worked on (active or paused). */
  text(): string | undefined {
    return this.value && (this.value.status === "active" || this.value.status === "paused") ? this.value.text : undefined;
  }

  isActive(): boolean { return this.value?.status === "active"; }

  apply(raw: unknown): boolean {
    if (!raw || typeof raw !== "object") return false;
    const event = raw as Record<string, unknown>;
    if (event.v === 1) {
      if (event.op === "clear") { this.value = undefined; return true; }
      if (event.op === "set" && validGoal(event.text)) {
        this.value = { id: "legacy", text: event.text.trim(), status: "active", phase: "implement", rounds: 0 };
        return true;
      }
      return false;
    }
    if (event.v === 3) {
      if (!validId(event.id)) return false;
      if (event.op === "set" && validGoal(event.text) && validScope(event.scope) && (event.approvedPlan === undefined || validPlan(event.approvedPlan))) {
        this.value = { id: event.id, text: event.text.trim(), status: "active", phase: "implement", rounds: 0, requirements: requirements(event.scope), ...(typeof event.approvedPlan === "string" ? { approvedPlan: event.approvedPlan } : {}) };
        return true;
      }
      const goal = this.value;
      if (!goal || goal.id !== event.id || (goal.status !== "active" && goal.status !== "paused")) return false;
      if (event.op === "resume" || event.op === "scope") {
        const { reason: _reason, ...rest } = goal;
        this.value = { ...rest, ...(event.op === "resume" ? { status: "active" as const, rounds: 0 } : {}),
          requirements: goal.requirements ?? requirements([goal.text]),
          phase: event.op === "resume" ? (goal.requirements?.length && goal.requirements.every((item) => item.ready) ? "audit" : "implement")
            : goal.requirements ? goal.phase : "implement" };
        return true;
      }
      const items = goal.requirements;
      const index = items?.findIndex((item) => item.id === event.requirement) ?? -1;
      if (!items || index < 0) return false;
      const item = items[index]!;
      let next: GoalRequirement[];
      if (event.op === "requirement" && goal.status === "active" && goal.phase === "implement") {
        next = items.map((current) => current === item ? { ...current, ready: true } : current);
      } else if (event.op === "gap" && goal.status === "active" && goal.phase === "audit") {
        const { evidence: _evidence, ...rest } = item;
        next = items.map((current) => current === item ? { ...rest, ready: false } : current);
        if (event.text !== undefined) {
          if (!validGoal(event.text) || items.length >= MAX_REQUIREMENTS) return false;
          const text = event.text.trim();
          if (items.some((current) => current.text.toLowerCase() === text.toLowerCase())) return false;
          next.push({ id: "R" + (items.length + 1), text, ready: false });
        }
      } else if (event.op === "invalidate" && goal.phase === "audit") {
        const { evidence: _evidence, ...rest } = item;
        next = items.map((current) => current === item ? rest : current);
      } else if (event.op === "check" && validCheck(event.argv)) {
        const { evidence: _evidence, ...rest } = item;
        const check = [...event.argv];
        next = items.map((current) => current === item ? { ...rest, check } : current);
      } else if (event.op === "evidence" && item.ready && event.receipt && typeof event.receipt === "object") {
        const receipt = event.receipt as Record<string, unknown>;
        if (!validId(receipt.id) || typeof receipt.commit !== "string" || !/^[a-f0-9]{40}([a-f0-9]{24})?$/.test(receipt.commit)
          || !validGoal(receipt.command) || !item.check || JSON.stringify(item.check) !== receipt.command) return false;
        const evidence = { id: receipt.id, commit: receipt.commit, command: receipt.command };
        next = items.map((current) => current === item ? { ...current, evidence } : current);
      } else return false;
      this.value = { ...goal, requirements: next };
      return true;
    }
    if (event.v !== 2 || !validId(event.id)) return false;
    if (event.op === "set" && validGoal(event.text)) {
      this.value = { id: event.id, text: event.text.trim(), status: "active", phase: "implement", rounds: 0 };
      return true;
    }
    if (!this.value || this.value.id !== event.id) return false;
    if (event.op === "status" && STATUSES.includes(event.status as GoalStatus)) {
      if (event.status === "dropped") { this.value = undefined; return true; }
      const { evidence: _evidence, reason: _reason, ...rest } = this.value;
      this.value = { ...rest, status: event.status as GoalStatus,
        ...(typeof event.evidence === "string" && event.evidence.trim() ? { evidence: cleanText(event.evidence, 600) } : {}),
        ...(typeof event.reason === "string" && event.reason.trim() ? { reason: cleanText(event.reason, 240) } : {}) };
      return true;
    }
    if (event.op === "round" && Number.isInteger(event.rounds) && (event.rounds as number) >= 0 && (event.phase === "implement" || event.phase === "audit")) {
      this.value = { ...this.value, rounds: Math.min(event.rounds as number, 1000), phase: event.phase };
      return true;
    }
    return false;
  }

  restore(branch: readonly unknown[]): void {
    this.value = undefined;
    // Collect only goal events while walking backward; stop at the newest valid set/clear
    // checkpoint, then replay that tiny list forward.
    const replay: unknown[] = [];
    for (let index = branch.length - 1; index >= 0; index--) {
      const raw = branch[index];
      if (!raw || typeof raw !== "object") continue;
      const entry = raw as Record<string, unknown>;
      if (entry.type !== "custom" || entry.customType !== GOAL_ENTRY || !entry.data || typeof entry.data !== "object") continue;
      const data = entry.data as Record<string, unknown>;
      replay.push(data);
      const validCheckpoint = data.op === "clear" && data.v === 1
        || data.op === "set" && ((data.v === 1 && validGoal(data.text))
          || (data.v === 2 && validId(data.id) && validGoal(data.text))
          || (data.v === 3 && validId(data.id) && validGoal(data.text) && validScope(data.scope) && (data.approvedPlan === undefined || validPlan(data.approvedPlan))));
      if (validCheckpoint) break;
    }
    for (let index = replay.length - 1; index >= 0; index--) this.apply(replay[index]);
  }

  private commit(event: GoalEvent): boolean {
    const previous = this.value;
    if (!this.apply(event)) return false;
    try {
      this.append(event);
      return true;
    } catch {
      this.value = previous;
      return false;
    }
  }

  set(text: string, scope: readonly string[] = [text], approvedPlan?: string): boolean {
    if (!validGoal(text) || !validScope(scope)) return false;
    return this.commit({ v: 3, op: "set", id: randomUUID(), text: text.trim(), scope: [...scope], ...(approvedPlan === undefined ? {} : { approvedPlan }) });
  }

  ensureScope(): boolean {
    return !!this.value && (!!this.value.requirements || this.commit({ v: 3, op: "scope", id: this.value.id }));
  }

  resume(): boolean {
    return !!this.value && this.commit({ v: 3, op: "resume", id: this.value.id });
  }

  ready(requirement: string): boolean {
    return !!this.value && this.commit({ v: 3, op: "requirement", id: this.value.id, requirement });
  }

  gap(requirement: string, text?: string): boolean {
    return !!this.value && this.commit({ v: 3, op: "gap", id: this.value.id, requirement, ...(text ? { text } : {}) });
  }

  approveCheck(requirement: string, argv: string[]): boolean {
    return !!this.value && this.commit({ v: 3, op: "check", id: this.value.id, requirement, argv });
  }

  invalidate(goalId: string, requirement: string): boolean {
    return this.commit({ v: 3, op: "invalidate", id: goalId, requirement });
  }

  verify(goalId: string, requirement: string, receipt: NonNullable<GoalRequirement["evidence"]>): boolean {
    return this.commit({ v: 3, op: "evidence", id: goalId, requirement, receipt });
  }

  setStatus(status: GoalStatus, detail: { evidence?: string; reason?: string } = {}): boolean {
    if (!this.value) return false;
    return this.commit({ v: 2, op: "status", id: this.value.id, status, ...detail });
  }

  setRound(rounds: number, phase: GoalPhase): boolean {
    if (!this.value) return false;
    if (this.value.rounds === rounds && this.value.phase === phase) return true;
    return this.commit({ v: 2, op: "round", id: this.value.id, rounds, phase });
  }

  clear(): boolean {
    if (!this.value) return true;
    return this.commit({ v: 2, op: "status", id: this.value.id, status: "dropped" });
  }
}
