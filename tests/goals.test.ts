import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { GOAL_ENTRY, GoalStore, MAX_GOAL_LENGTH, type GoalEvent } from "../src/goals.ts";
import { GOAL_TOOL, GoalLoop, goalProgress } from "../src/goal-loop.ts";
import { TodoStore } from "../src/tasks.ts";
import type { ModelRoleManager } from "../src/model-roles.ts";

const entry = (data: unknown) => ({ type: "custom", customType: GOAL_ENTRY, data });
const SHA = "a".repeat(40);
const CHECK = ["npm", "test"];

test("goal store persists full text and tracks each approved requirement across replay", () => {
  const events: unknown[] = [];
  const store = new GoalStore((event) => events.push(entry(event)));
  const text = "Full objective\n" + "x".repeat(MAX_GOAL_LENGTH - "Full objective\n".length);
  assert.equal(store.set(text, ["P0", "P1", "P2"], "Full approved plan"), true);
  assert.equal(store.ready("R1"), true);
  assert.equal(store.approveCheck("R1", CHECK), true);
  assert.equal(store.setRound(1, "audit"), true);
  assert.equal(store.verify(store.current()!.id, "R1", { id: "e1", commit: SHA, command: JSON.stringify(CHECK) }), true);
  assert.equal(store.setStatus("paused", { reason: "limit" }), true);
  assert.equal(store.set(text + "z"), false);
  const restored = new GoalStore(() => {});
  restored.restore(events);
  assert.deepEqual(restored.current(), store.current());
  assert.equal(restored.text(), text);
  assert.equal(restored.current()?.approvedPlan, "Full approved plan");
  const snapshot = restored.current()!;
  snapshot.requirements!.splice(1);
  assert.equal(restored.current()?.requirements?.length, 3);
});

test("legacy branch state is restored and migrated without old task completion", () => {
  const store = new GoalStore(() => {});
  store.restore([
    entry({ v: 1, op: "set", text: "valid previous goal" }),
    entry({ v: 3, op: "set", id: "malformed", text: "not a checkpoint", scope: [] }),
    entry({ v: 2, op: "status", id: "other", status: "complete" })
  ]);
  assert.equal(store.text(), "valid previous goal");
  assert.equal(store.resume(), true);
  assert.deepEqual(store.current()?.requirements, [{ id: "R1", text: "valid previous goal", ready: false }]);
});

function harness(maxRounds = 3, save?: (event: GoalEvent) => void) {
  const events = new Map<string, (...args: any[]) => any>();
  const commands = new Map<string, (args: string, ctx: ExtensionContext) => Promise<void>>();
  const tools = new Map<string, { execute: (...args: any[]) => Promise<any> }>();
  const sent: string[] = [];
  const notices: string[] = [];
  const reports: Array<{ content: string; customType: string }> = [];
  const companionEvents: Array<{ channel: string; payload: unknown }> = [];
  let failDisplay = false;
  const roleCalls: string[] = [];
  const verificationCalls: string[][] = [];
  const verificationCommits: Array<string | undefined> = [];
  const questions: Array<{ title: string; message: string }> = [];
  let confirm: () => boolean | Promise<boolean> = () => false;
  let leaf = "first";
  let planActive = false;
  let idle = true;
  let pending = false;
  let candidate = SHA;
  let verificationFailure: "check" | "precondition" | "infrastructure" | undefined;
  let failRole = false;
  let active = [GOAL_TOOL];
  const pi = {
    on(name: string, handler: (...args: any[]) => any) { events.set(name, handler); },
    registerCommand(name: string, spec: { handler: any }) { commands.set(name, spec.handler); },
    registerTool(tool: { name: string; execute: any }) { tools.set(tool.name, tool); },
    getActiveTools: () => [...active],
    setActiveTools: (names: string[]) => { active = [...names]; },
    getAllTools: () => [...tools.keys()].map((name) => ({ name })),
    events: { emit(channel: string, payload: unknown) { companionEvents.push({ channel, payload }); } },
    sendMessage(message: { content: string; customType: string; display: boolean }, options: { triggerTurn: boolean }) {
      assert.equal(message.display, !options.triggerTurn);
      if (options.triggerTurn) sent.push(message.content);
      else if (failDisplay) throw new Error("transcript unavailable");
      else reports.push(message);
    }
  } as unknown as ExtensionAPI;
  const ctx = { cwd: "/fake", hasUI: false, mode: "print", isIdle: () => idle, hasPendingMessages: () => pending,
    signal: new AbortController().signal, sessionManager: { getLeafId: () => leaf },
    ui: { notify(message: string) { notices.push(message); }, confirm(title: string, message: string) { questions.push({ title, message }); return confirm(); } } } as unknown as ExtensionContext;
  const goals = new GoalStore(save ?? (() => {}));
  const todos = new TodoStore(() => {});
  const roles = { activateTemporaryWithResult: async (role: string) => {
    roleCalls.push("on:" + role);
    if (failRole) throw new Error("role unavailable");
    return { role, outcome: "applied", provider: "test", model: "actual", thinking: "high", fallbackIndex: 1,
      restore: async () => { roleCalls.push("off:" + role); } };
  } } as unknown as ModelRoleManager;
  const completed: string[] = [];
  const loop = new GoalLoop(pi, { goals: () => goals, todos: () => todos, roles, planActive: () => planActive, maxRounds: () => maxRounds,
    candidate: async () => candidate, verifyCheck: async (_cwd, argv, _signal, commit) => {
      verificationCalls.push([...argv]);
      verificationCommits.push(commit);
      if (verificationFailure) return { error: "failed", kind: verificationFailure };
      return { commit: candidate };
    }, completed: (_ctx, goal) => completed.push(goal.text) });
  loop.register();
  const settle = (outcome = "completed", extra: object = {}) => events.get("agent_before_settle")!({ outcome, continue: false, entries: [], context: { canContinue: true }, ...extra }, ctx);
  const tool = (params: object, signal?: AbortSignal) => tools.get(GOAL_TOOL)!.execute("id", params, signal, undefined, ctx);
  const guard = (toolName: string, input: object = {}) => events.get("tool_call")!({ toolName, input }, ctx);
  return { events, commands, ctx, goals, todos, sent, notices, reports, companionEvents, failDisplay: () => { failDisplay = true; }, roleCalls, completed, settle, tool, guard,
    loop, verificationCalls, verificationCommits, questions,
    setConfirmation: (answer: () => boolean | Promise<boolean>) => { Object.assign(ctx, { hasUI: true }); confirm = answer; },
    setLeaf: (value: string) => { leaf = value; },
    finalAuditTurn: () => events.get("turn_end")!({ outcome: "completed", continue: false, message: { role: "assistant", stopReason: "stop" } }, ctx),
    active: () => active, run: () => events.get("before_agent_start")!({}, ctx),
    setPlan: (value: boolean) => { planActive = value; }, setIdle: (v: boolean) => { idle = v; },
    setPending: (v: boolean) => { pending = v; }, setCandidate: (v: string) => { candidate = v; },
    setVerificationFails: (v: boolean) => { if (v) verificationFailure = "check"; else verificationFailure = undefined; },
    setVerificationFailure: (kind: "check" | "precondition" | "infrastructure") => { verificationFailure = kind; },
    setRoleFailure: () => { failRole = true; },
    command: (text: string) => commands.get("goal")!(text, ctx) };
}

test("reviewed P0/P1/P2 scope survives scratch todo replacement and earlier goal completion", async () => {
  const h = harness(8);
  h.goals.set("Old objective");
  h.goals.setStatus("complete", { evidence: "legacy" });
  h.todos.write([{ title: "P0", status: "completed" }]);
  await h.loop.start(h.ctx, "Ship all three", ["P0", "P1", "P2"], "full plan contents");
  assert.deepEqual(h.sent, [`[PI-JAR GOAL ${h.goals.current()!.id}] Work toward the active goal: Ship all three`]);
  const injected = await h.run();
  assert.match(injected.message.content, /full plan contents/);
  assert.match((await h.tool({ action: "get" })).content[0].text, /R1 P0[\s\S]*R2 P1[\s\S]*R3 P2/);
  assert.equal((await h.tool({ action: "ready", requirement: "R1" })).details.ok, true);
  h.todos.write([{ title: "P0", status: "completed" }]);
  assert.equal((await h.settle()).continue, true);
  assert.equal(h.goals.current()?.phase, "implement");
  assert.equal(h.goals.current()?.requirements?.length, 3);
  assert.equal(h.goals.current()?.requirements?.[1]?.ready, false);
  assert.match(h.notices.join(" "), /test\/actual · high \(fallback 1\)/);
});

test("goal tool stays registered once used; static context is deduplicated", async () => {
  const h = harness();
  await h.run();
  assert.deepEqual(h.active(), []);
  await h.command("Ship it");
  const injected = await h.run();
  assert.deepEqual(h.active(), [GOAL_TOOL]);
  const message = injected.message;
  const normal = { role: "user", content: "normal" };
  const pruned = await h.events.get("context")!({ messages: [message, normal, message] }, h.ctx);
  assert.deepEqual(pruned.messages, [message, normal]);
  h.goals.setStatus("complete");
  await h.events.get("session_start")!({}, h.ctx);
  await h.run();
  assert.deepEqual(h.active(), []);
});

test("paused implementation stays guarded until the managed turn settles", async () => {
  const h = harness();
  await h.command("Ship it");
  await h.run();
  h.loop.pause(h.ctx, "blocked");
  assert.equal((await h.guard("edit", { path: "code.ts" }))?.block, true);
  assert.equal(await h.guard("read", { path: "code.ts" }), undefined);
});

test("failed role activation keeps the managed turn read-only", async () => {
  const h = harness();
  await h.command("Ship it");
  h.setRoleFailure();
  await h.run();
  assert.equal(h.goals.current()?.status, "paused");
  assert.equal((await h.guard("edit", { path: "code.ts" }))?.block, true);
});

test("goal context excludes contracts and continuations from a replaced goal", async () => {
  const h = harness();
  await h.command("First goal");
  const first = (await h.run()).message;
  const firstId = h.goals.current()!.id;
  h.loop.pause(h.ctx, "replace");
  h.goals.set("Second goal");
  const second = (await h.run()).message;
  const messages = [first, { customType: "pi-jar.goal-continuation", content: `[PI-JAR GOAL ${firstId}] old` }, second];
  const projected = await h.events.get("context")!({ messages }, h.ctx);
  assert.deepEqual(projected.messages, [second]);
});

test("audit locks all mutation and unknown tools even after recording a gap", async () => {
  const h = harness();
  await h.command("Ship it");
  await h.run();
  await h.tool({ action: "ready", requirement: "R1" });
  assert.equal((await h.settle()).continue, true);
  assert.equal(h.goals.current()?.phase, "audit");
  assert.equal(await h.guard("read", { path: "code.ts" }), undefined);
  assert.equal((await h.tool({ action: "gap", requirement: "R1", text: "Add integration test" })).details.ok, true);
  assert.equal(h.goals.current()?.phase, "audit");
  for (const name of ["edit", "write", "bash", "jar_shell", "jar_delegate", "jar_subagent", "mcp_tool"]) assert.equal((await h.guard(name))?.block, true, name);
  assert.equal((await h.settle()).continue, true);
  assert.equal(h.goals.current()?.phase, "implement");
  assert.equal(h.goals.current()?.requirements?.[1]?.text, "Add integration test");
  assert.equal(await h.guard("edit", { path: "code.ts" }), undefined);
});

test("completion rejects free text, fake receipts, unapproved checks and a different HEAD", async () => {
  const h = harness();
  await h.command("Ship it");
  await h.run();
  await h.tool({ action: "ready", requirement: "R1" });
  await h.settle();
  assert.equal((await h.tool({ action: "complete", evidence: "tests passed" })).details.ok, false);
  assert.equal((await h.tool({ action: "verify", requirement: "R1", argv: ["rm"] })).details.ok, false);
  assert.deepEqual(h.verificationCalls, []);
  assert.equal((await h.tool({ action: "complete", receipts: ["forged"] })).details.ok, false);
  await h.command('check R1 ["npm","test"]');
  assert.equal((await h.tool({ action: "verify", requirement: "R1", argv: ["wrong"] })).details.ok, true);
  assert.deepEqual(h.verificationCalls, [CHECK]);
  const receipts = [h.goals.current()!.requirements![0]!.evidence!.id];
  h.setCandidate("b".repeat(40));
  assert.equal((await h.tool({ action: "complete", receipts })).details.ok, false);
  h.setCandidate(SHA);
  assert.equal((await h.tool({ action: "complete", receipts })).details.ok, true);
  assert.equal(h.goals.current()?.status, "complete");
  assert.deepEqual(h.completed, ["Ship it"]);
});

test("failed or aborted recheck cannot reuse the previous successful receipt", async () => {
  const h = harness();
  await h.command("Ship it");
  await h.run();
  await h.command('check R1 ["npm","test"]');
  await h.tool({ action: "ready", requirement: "R1" });
  await h.settle();
  assert.equal((await h.tool({ action: "verify", requirement: "R1" })).details.ok, true);
  const receipts = [h.goals.current()!.requirements![0]!.evidence!.id];
  h.setVerificationFails(true);
  assert.equal((await h.tool({ action: "verify", requirement: "R1" })).details.ok, false);
  assert.equal(h.goals.current()?.requirements?.[0]?.evidence, undefined);
  assert.equal((await h.tool({ action: "complete", receipts })).details.ok, false);
});

test("verification failure category determines whether readiness is reopened", async () => {
  for (const kind of ["check", "precondition", "infrastructure"] as const) {
    const h = harness();
    await h.command("Ship it");
    await h.run();
    await h.command('check R1 ["npm","test"]');
    await h.tool({ action: "ready", requirement: "R1" });
    await h.settle();
    h.setVerificationFailure(kind);
    assert.equal((await h.tool({ action: "verify", requirement: "R1" })).details.ok, false);
    assert.equal(h.goals.current()?.requirements?.[0]?.ready, kind !== "check", kind);
    if (kind === "check") assert.equal(h.goals.current()?.status, "active", kind);
    else assert.equal(h.goals.current()?.status, "paused", kind);
  }
});

test("implementation and audit gaps can advance without an approved verifier", async () => {
  const h = harness(8);
  await h.loop.start(h.ctx, "Ship the milestones", ["First", "Second"], "pinned plan");
  await h.run();
  await h.tool({ action: "ready", requirement: "R1" });
  assert.equal((await h.settle()).continue, true);
  assert.equal(h.goals.current()?.phase, "implement");
  await h.tool({ action: "ready", requirement: "R2" });
  assert.equal((await h.settle()).continue, true);
  assert.equal(h.goals.current()?.phase, "audit");
  assert.equal((await h.tool({ action: "gap", requirement: "R2" })).details.ok, true);
  assert.equal((await h.guard("edit"))?.block, true, "a gap does not release the current audit fence");
  assert.equal((await h.settle()).continue, true);
  assert.equal(h.goals.current()?.phase, "implement");
  assert.deepEqual(h.reports, []);
});

test("audit pauses once for exact approvals, and the last explicit check resumes the same goal", async () => {
  const log: GoalEvent[] = [];
  const h = harness(8, (event) => log.push(event));
  await h.loop.start(h.ctx, "Ship the milestones", ["First", "Second", "Third"], "pinned plan");
  await h.run();
  await h.command('check R1 ["npm","test"]');
  for (const requirement of ["R1", "R2", "R3"]) await h.tool({ action: "ready", requirement });
  assert.equal((await h.settle()).continue, true, "one audit turn can use available approved checks");
  const verified = await h.tool({ action: "verify", requirement: "R1" });
  assert.equal(verified.details.ok, true);
  assert.equal((await h.tool({ action: "verify", requirement: "R2", argv: ["unapproved"] })).details.ok, false);
  assert.equal(await h.settle(), undefined);
  await h.events.get("agent_settled")!({ aborted: false }, h.ctx);
  const paused = h.goals.current()!;
  assert.equal(paused.status, "paused");
  assert.match(paused.reason!, /Awaiting verification approval/);
  assert.match(h.reports.at(-1)!.content, /R2, R3.*\/goal check-resume/);
  assert.equal(await h.settle(), undefined);
  assert.equal(h.reports.length, 2, "no repeated notice for an already paused goal");
  const restored = new GoalStore(() => {});
  restored.restore(log.map(data => ({ type: "custom", customType: GOAL_ENTRY, data })));
  assert.deepEqual(restored.current(), paused, "needs-approval state and earlier receipt survive reload");

  await h.events.get("input")!({ source: "extension", text: "Full milestone E2E" }, h.ctx);
  assert.equal(await h.run(), undefined, "ordinary remote chat must not inject an active goal contract");
  assert.equal((await h.tool({ action: "block", reason: "try again" })).details.ok, false);
  await h.command("resume");
  assert.equal(h.sent.length, 1);
  assert.match(h.reports.at(-1)!.content, /R2, R3/);
  assert.deepEqual(h.goals.current(), paused);
  const ordinary = { role: "user", content: "hello" };
  const projection = await h.events.get("context")!({ messages: [h.reports.at(-1), ordinary] }, h.ctx);
  assert.deepEqual(projection.messages, [ordinary], "display-only guidance is never included in model context");

  await h.command("check-resume R2 bad-json");
  assert.equal(h.goals.current()?.requirements?.[1]?.check, undefined);
  await h.command('check-resume R2 ["go","test","./..."]');
  assert.equal(h.goals.current()?.status, "paused");
  assert.match(h.reports.at(-1)!.content, /for R3\./);
  assert.equal(h.sent.length, 1);
  await Promise.all([h.command('check-resume R3 ["go","vet","./..."]'), h.command("resume")]);
  assert.equal(h.sent.length, 2, "single native continuation");
  assert.deepEqual(h.verificationCalls, [CHECK], "approval does not itself execute the command");
  assert.equal(h.goals.current()?.id, paused.id);
  assert.equal(h.goals.current()?.phase, "audit");
  assert.deepEqual(h.goals.current()?.requirements?.[0]?.evidence, paused.requirements?.[0]?.evidence);
  assert.equal((await h.tool({ action: "verify", requirement: "R2" })).details.ok, true);
  assert.equal((await h.tool({ action: "verify", requirement: "R3" })).details.ok, true);
  const receipts = h.goals.current()!.requirements!.map(item => item.evidence!.id);
  assert.equal((await h.tool({ action: "complete", receipts })).details.ok, true);
});

test("resuming a paused audit with an open gap starts implementation, not another read-only audit", async () => {
  const h = harness();
  h.goals.set("Fix a real gap");
  h.goals.ready("R1");
  h.goals.setRound(1, "audit");
  h.goals.gap("R1");
  h.goals.setStatus("paused", { reason: "interrupted" });
  await h.command("resume");
  assert.equal(h.goals.current()?.phase, "implement");
  await h.run();
  assert.equal(await h.guard("edit"), undefined);
});

test("Pi approval binds exact argv and auto-verifies, then settlement completes from receipts", { skip: process.platform === "win32" }, async () => {
  const h = harness(8);
  await h.command("Ship it");
  await h.run();
  await h.tool({ action: "ready", requirement: "R1" });
  await h.settle();
  h.setConfirmation(() => true);
  const response = await h.tool({ action: "request_check", requirement: "R1", argv: CHECK, reason: "Runs the full regression suite" });
  assert.equal(response.details.ok, true);
  assert.equal(h.questions.length, 1);
  assert.match(h.questions[0]!.message, /Exact command arguments: \["npm","test"\]/);
  assert.match(h.questions[0]!.message, new RegExp(SHA));
  assert.deepEqual(h.verificationCalls, [CHECK]);
  assert.deepEqual(h.verificationCommits, [SHA]);
  assert.equal(h.goals.current()?.status, "active");
  await h.finalAuditTurn();
  assert.equal(h.verificationCalls.length, 1, "never rerun the current receipt");
  assert.equal(await h.settle(), undefined);
  assert.equal(h.goals.current()?.status, "complete");
  assert.match(h.reports.at(-1)!.content, /Goal complete: 1 approved check/);
});

test("approval is not reused after denial, cancellation, a changed candidate, or a changed branch", { skip: process.platform === "win32" }, async () => {
  for (const scenario of ["no", "cancel", "commit", "branch"] as const) {
    const h = harness();
    await h.command("Ship it");
    await h.run();
    await h.tool({ action: "ready", requirement: "R1" });
    await h.settle();
    const controller = new AbortController();
    h.setConfirmation(() => {
      if (scenario === "cancel") controller.abort();
      if (scenario === "commit") h.setCandidate("b".repeat(40));
      if (scenario === "branch") h.setLeaf("second");
      return scenario !== "no";
    });
    const result = await h.tool({ action: "request_check", requirement: "R1", argv: CHECK, approved: true }, controller.signal);
    assert.equal(result.details.ok, false, scenario);
    assert.deepEqual(h.verificationCalls, [], scenario);
    assert.equal(h.goals.current()?.requirements?.[0]?.check, undefined, scenario);
    if (scenario === "no") assert.equal(h.goals.current()?.status, "paused");
  }
});

test("approved checks run when the auditor forgets verify, and a real failure reopens implementation", async () => {
  for (const fails of [false, true]) {
    const h = harness(8);
    await h.command("Ship it");
    await h.run();
    await h.command('check R1 ["npm","test"]');
    await h.tool({ action: "ready", requirement: "R1" });
    await h.settle();
    h.setVerificationFails(fails);
    await h.finalAuditTurn();
    assert.deepEqual(h.verificationCalls, [CHECK]);
    assert.equal(h.goals.current()?.requirements?.[0]?.ready, !fails);
    const continuation = await h.settle();
    if (fails) {
      assert.equal(continuation?.continue, true);
      assert.equal(h.goals.current()?.phase, "implement");
    } else {
      assert.equal(continuation, undefined);
      assert.equal(h.goals.current()?.status, "complete");
    }
  }
});

test("parallel or headless check requests cannot invent approval", { skip: process.platform === "win32" }, async () => {
  const h = harness();
  await h.command("Ship it");
  await h.run();
  await h.tool({ action: "ready", requirement: "R1" });
  await h.settle();
  const request = { action: "request_check", requirement: "R1", argv: CHECK };
  assert.equal((await h.tool(request)).details.ok, false);
  assert.deepEqual(h.questions, []);
  let answer!: (value: boolean) => void;
  h.setConfirmation(() => new Promise(resolve => { answer = resolve; }));
  const pending = h.tool(request);
  await Promise.resolve();
  assert.equal((await h.tool(request)).details.ok, false);
  assert.equal(h.questions.length, 1);
  assert.equal((await h.tool({ action: "verify" })).details.ok, false);
  answer(true);
  assert.equal((await pending).details.ok, true);
  assert.deepEqual(h.verificationCalls, [CHECK]);
});

test("resume is single-flight for restored active/idle, busy, and queued sessions", async () => {
  const h = harness();
  h.goals.set("Ship it");
  h.setIdle(false);
  await h.command("resume");
  h.setIdle(true);
  h.setPending(true);
  await h.command("resume");
  assert.deepEqual(h.sent, []);
  h.setPending(false);
  await Promise.all([h.command("resume"), h.command("resume")]);
  assert.deepEqual(h.sent, [`[PI-JAR GOAL ${h.goals.current()!.id}] Resume work on the active goal: Ship it`]);
  await h.run();
  await h.events.get("agent_settled")!({ aborted: true }, h.ctx);
  assert.equal(h.goals.current()?.status, "paused");
  assert.match(h.goals.current()?.reason ?? "", /interrupted/);
});

test("an assistant-final preview can continue with the goal draft; only actual rejection pauses", async () => {
  const h = harness();
  await h.command("Ship it");
  await h.run();
  assert.equal(h.loop.ownsCurrentTurn(), true);
  const earlier = { type: "custom", customType: "other", data: {} };
  const continuation = await h.settle("completed", { context: { canContinue: false }, entries: [earlier] });
  assert.equal(continuation?.continue, true);
  assert.equal(continuation?.entries[0], earlier);
  assert.match(continuation?.entries[1]?.content, /Continue until each open requirement/);
  assert.equal(h.goals.current()?.status, "active");
  await h.events.get("agent_settled")!({ aborted: false }, h.ctx);
  assert.equal(h.loop.ownsCurrentTurn(), false);
  assert.equal(h.goals.current()?.status, "paused");
  assert.match(h.goals.current()?.reason ?? "", /could not continue after applying/);
  const accepted = harness();
  await accepted.command("Ship it");
  await accepted.run();
  await accepted.settle("completed", { context: { canContinue: false } });
  await accepted.events.get("agent_start")!({}, accepted.ctx);
  await accepted.events.get("agent_settled")!({ aborted: false }, accepted.ctx);
  assert.equal(accepted.goals.current()?.status, "active");
});

test("journal failures never dispatch a phantom continuation", async () => {
  const broken = harness(3, (event) => { if (event.op === "round" || event.op === "resume") throw Error("write denied"); });
  await broken.command("Ship it");
  await broken.run();
  assert.equal(await broken.settle(), undefined);
  assert.equal(broken.goals.current()?.rounds, 0);
  await broken.command("resume");
  assert.equal(broken.sent.length, 1);
  assert.match(broken.notices.join(" "), /could not persist/);
});

test("block and complete do not release the audit fence inside the same turn", async () => {
  for (const action of ["block", "complete"]) {
    const h = harness();
    await h.command("Ship it");
    await h.run();
    await h.command('check R1 ["npm","test"]');
    await h.tool({ action: "ready", requirement: "R1" });
    await h.settle();
    const verified = await h.tool({ action: "verify", requirement: "R1" });
    assert.equal(verified.details.ok, true);
    const receipts = [h.goals.current()!.requirements![0]!.evidence!.id];
    assert.equal((await h.tool({ action, receipts })).details.ok, true);
    assert.equal((await h.guard("edit"))?.block, true, action);
    assert.equal((await h.guard("mcp_tool"))?.block, true, action);
    await h.events.get("agent_settled")!({ aborted: false }, h.ctx);
    assert.equal(await h.guard("edit"), undefined, "a later interaction after settlement is outside that audit");
  }
});

test("unfinished scratch tasks alone do not start the goal loop", async () => {
  const h = harness();
  h.todos.add("Ordinary todo");
  assert.equal(await h.settle(), undefined);
  assert.deepEqual(h.sent, []);
  const store = new GoalStore(() => {});
  assert.equal(store.set("Long " + "x".repeat(98)), true);
  assert.match(goalProgress(store.current(), h.todos.all()) ?? "", /0\/1 verified/);
  assert.doesNotMatch(goalProgress(store.current(), h.todos.all()) ?? "", /x{90}/);
});


test("goal status emits only redacted Companion text even if local display fails, without a model turn", async () => {
  const h = harness();
  await h.command("private objective");
  assert.ok(h.goals.approveCheck("R1", ["echo", "private-check-argument"]));
  await h.run();
  h.sent.length = 0;
  await h.command("status");
  assert.match(h.reports.at(-1)?.content ?? "", /private objective/);
  const expected = { channel: "companion:goal-status", payload: { text: "Goal active · phase implement · round 0/3" } };
  assert.deepEqual(h.companionEvents, [expected]);
  h.failDisplay();
  await h.command("status");
  assert.deepEqual(h.companionEvents, [expected, expected]);
  assert.match(h.notices.at(-1) ?? "", /private objective/);
  assert.deepEqual(h.sent, []);
});
