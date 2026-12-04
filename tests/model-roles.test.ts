import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRoleManager, normalizeSpec, parseRoleConfig, premiumRoleWarnings, resolveRole } from "../src/model-roles.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

function withAgentDir(run: (directory: string) => Promise<void>) {
  return async () => {
    const original = process.env.PI_CODING_AGENT_DIR;
    const directory = mkdtempSync(join(tmpdir(), "pi-jar-roles-"));
    process.env.PI_CODING_AGENT_DIR = directory;
    try { await run(directory); }
    finally {
      if (original === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = original;
      rmSync(directory, { recursive: true, force: true });
    }
  };
}

function harness(options: { activateDefault?: () => boolean } = {}) {
  const commands = new Map<string, (args: string, ctx: ExtensionContext) => Promise<void>>();
  const events = new Map<string, (event: unknown, ctx: ExtensionContext) => Promise<void>>();
  const notices: string[] = [];
  const models: string[] = [];
  const thinking: string[] = [];
  let currentThinking = "off";
  const pi = {
    on(name: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<void>) { events.set(name, handler); },
    registerCommand(name: string, spec: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) { commands.set(name, spec.handler); },
    async setModel(model: { id: string }) { models.push(model.id); return true; },
    setThinkingLevel(level: string) { currentThinking = level; thinking.push(level); },
    getThinkingLevel: () => currentThinking
  } as unknown as ExtensionAPI;
  const ctx = {
    hasUI: false, mode: "print", cwd: undefined as string | undefined,
    ui: { notify(message: string) { notices.push(message); }, setStatus() {}, theme: { fg: (_: string, value: string) => value } },
    modelRegistry: { find: (_provider: string, id: string) => ({ provider: "test", id }) }
  } as unknown as ExtensionContext & { cwd?: string };
  const manager = new ModelRoleManager(pi);
  manager.register(undefined, options);
  return { commands, events, notices, models, thinking, ctx, manager };
}

test("roles rejects incomplete assignment, persists valid role and activates authenticated model", withAgentDir(async (directory) => {
  const h = harness();
  await h.commands.get("roles")!("set plan test/", h.ctx);
  assert.equal(h.manager.get("plan"), undefined);
  await h.commands.get("roles")!("set plan test/model high", h.ctx);
  assert.deepEqual(h.manager.get("plan"), { provider: "test", model: "model", thinking: "high" });
  const saved = JSON.parse(readFileSync(join(directory, "pi-jar-roles.json"), "utf8"));
  assert.deepEqual(saved, { version: 2, roles: { plan: "test/model:high" } });
  await h.commands.get("roles")!("plan", h.ctx);
  assert.deepEqual(h.models, ["model"]);
  assert.ok(h.notices.some((notice) => notice.includes("Usage:")));
}));

test("child role startup loads assignments without overriding CLI-selected model or effort", withAgentDir(async (directory) => {
  writeFileSync(join(directory, "pi-jar-roles.json"), JSON.stringify({ version: 2, roles: { default: "p/base:low", worker: "p/worker:high" } }));
  const h = harness({ activateDefault: () => false });
  await h.events.get("session_start")!({}, h.ctx);
  assert.deepEqual(h.models, []);
  assert.deepEqual(h.thinking, []);
  assert.equal(h.manager.activeRole(), undefined);
  assert.deepEqual(h.manager.get("worker"), { provider: "p", model: "worker", thinking: "high" });
}));

test("specs normalize models, aliases, effort suffixes and the default wildcard", () => {
  assert.equal(normalizeSpec("anthropic/claude-opus-5-5:high"), "anthropic/claude-opus-5-5:high");
  assert.equal(normalizeSpec("@slow"), "@slow");
  assert.equal(normalizeSpec("*"), "@default");
  assert.equal(normalizeSpec("openrouter/meta/llama:free"), "openrouter/meta/llama:free", "unknown suffix stays in the model id");
  for (const bad of ["", "model", "/x", "x/", "@Bad", "a b/c"]) assert.equal(normalizeSpec(bad), undefined, bad);
});

test("aliases resolve through chains; referring effort wins; cycles and missing targets are errors", () => {
  const roles = { default: "p/base:low", slow: "p/big:medium", plan: "@slow:high", advisor: "@plan", loop1: "@loop2", loop2: "@loop1", ghost: "@nobody" };
  assert.deepEqual(resolveRole(roles, "plan"), { provider: "p", model: "big", thinking: "high", via: ["plan", "slow"] });
  assert.deepEqual(resolveRole(roles, "advisor"), { provider: "p", model: "big", thinking: "high", via: ["advisor", "plan", "slow"] });
  assert.match((resolveRole(roles, "loop1") as { error: string }).error, /cycle/);
  assert.match((resolveRole(roles, "ghost") as { error: string }).error, /not assigned/);
  assert.equal(resolveRole(roles, "commit"), undefined);
});

test("v1 files migrate in memory; invalid entries are dropped", () => {
  const config = parseRoleConfig({ version: 1, roles: {
    plan: { provider: "p", model: "m", thinking: "high" }, smol: { provider: "p" }, "Bad Name": { provider: "p", model: "m" }
  } });
  assert.deepEqual(config, { version: 2, roles: { plan: "p/m:high" } });
  assert.deepEqual(parseRoleConfig({ version: 3, roles: { plan: "p/m" } }).roles, {});
  const full = parseRoleConfig({ version: 2, roles: { review: "p/r" }, cycleOrder: ["smol", "smol", "BAD"], tags: { review: { name: "Reviewer", color: "accent" } } });
  assert.deepEqual(full.cycleOrder, ["smol"]);
  assert.deepEqual(full.tags, { review: { name: "Reviewer", color: "accent" } });
});

test("project roles override global ones, custom roles list after built-ins, and cycling follows the order", withAgentDir(async (directory) => {
  writeFileSync(join(directory, "pi-jar-roles.json"), JSON.stringify({ version: 2, roles: { default: "p/global", smol: "p/small", review: "@default" }, cycleOrder: ["smol", "default"] }));
  const project = mkdtempSync(join(tmpdir(), "pi-jar-project-"));
  try {
    mkdirSync(join(project, ".pi"));
    writeFileSync(join(project, ".pi", "pi-jar-roles.json"), JSON.stringify({ version: 2, roles: { default: "p/project:low" } }));
    const h = harness();
    (h.ctx as { cwd?: string }).cwd = project;
    await h.events.get("session_start")!({}, h.ctx);
    assert.deepEqual(h.models, ["project"], "session starts on the project default role");
    assert.equal(h.manager.scopeOf("default"), "project");
    assert.deepEqual(h.manager.get("review"), { provider: "p", model: "project", thinking: "low" });
    const list = h.manager.list();
    assert.deepEqual(list.slice(0, 12).map((row) => row.role), ["default", "smol", "slow", "plan", "implement", "advisor", "moderator", "scout", "worker", "reviewer", "task", "commit"]);
    assert.equal(list.at(-1)?.role, "review");
    assert.equal(list.at(-1)?.custom, true);
    assert.equal(await h.manager.cycle(h.ctx), "smol");
    assert.equal(await h.manager.cycle(h.ctx), "default");
    h.manager.update("smol", "p/tiny", "project");
    assert.match(readFileSync(join(project, ".pi", "pi-jar-roles.json"), "utf8"), /p\/tiny/);
    assert.match(h.manager.summary(), /default→project/);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}));

test("fallback configuration is normalized and project lists override global lists", withAgentDir(async (directory) => {
  const h = harness();
  h.manager.update("slow", "p/backup:low");
  await h.commands.get("roles")!("fallback advisor @slow p/last:high @slow", h.ctx);
  assert.deepEqual(h.manager.fallbackSpecs("advisor"), ["@slow", "p/last:high"]);
  assert.equal(h.manager.resolveSpec("@slow").model, "backup");
  assert.equal(h.manager.resolveSpec("@slow:high").thinking, "high");
  assert.deepEqual(JSON.parse(readFileSync(join(directory, "pi-jar-roles.json"), "utf8")).fallbacks.advisor, ["@slow", "p/last:high"]);
  assert.throws(() => h.manager.updateFallbacks("advisor", ["invalid"]), /Invalid fallback/);
  assert.throws(() => h.manager.updateFallbacks("advisor", Array(9).fill("p/a")), /At most 8/);
  assert.throws(() => h.manager.resolveSpec("@missing"), /not assigned/);
  const project = mkdtempSync(join(tmpdir(), "pi-jar-fallbacks-"));
  try {
    mkdirSync(join(project, ".pi"));
    writeFileSync(join(project, ".pi", "pi-jar-roles.json"), JSON.stringify({ version: 2, roles: {}, fallbacks: { advisor: ["p/project"] } }));
    h.manager.load(project);
    assert.deepEqual(h.manager.fallbackSpecs("advisor"), ["p/project"]);
    await h.commands.get("roles")!("fallback advisor clear --project", h.ctx);
    assert.deepEqual(h.manager.fallbackSpecs("advisor"), []);
    h.manager.load(project);
    assert.deepEqual(h.manager.fallbackSpecs("advisor"), [], "empty list disables inherited fallbacks after reload");
    h.manager.load();
    assert.deepEqual(h.manager.fallbackSpecs("advisor"), ["@slow", "p/last:high"]);
  } finally { rmSync(project, { recursive: true, force: true }); }
}));

test("fallback parsing drops malformed entries and retains explicit empty lists", () => {
  assert.deepEqual(parseRoleConfig({ version: 2, roles: {}, fallbacks: { advisor: ["p/m", "bad", null, "p/m"], commit: [], BAD: ["p/m"] } }).fallbacks,
    { advisor: ["p/m"], commit: [] });
});

test("temporary activation restores the previous model and effort", withAgentDir(async () => {
  const h = harness();
  h.manager.update("advisor", "p/auditor:xhigh");
  (h.ctx as { model?: unknown }).model = { provider: "p", id: "previous" };
  const restore = await h.manager.activateTemporary("advisor", h.ctx);
  assert.equal(h.manager.activeRole(), "advisor");
  await restore();
  assert.deepEqual(h.models, ["auditor", "previous"]);
  assert.deepEqual(h.thinking, ["xhigh", "off"]);
  assert.equal(h.manager.activeRole(), undefined);
}));

test("a model picked by the user during a temporary role is kept on restore", withAgentDir(async () => {
  const h = harness();
  h.manager.update("implement", "p/builder");
  (h.ctx as { model?: unknown }).model = { provider: "p", id: "previous" };
  const restore = await h.manager.activateTemporary("implement", h.ctx);
  assert.equal(h.manager.activeRole(), "implement", "pi-jar's own switch is not treated as manual");
  await h.events.get("model_select")!({ source: "set" }, h.ctx);
  assert.equal(h.manager.activeRole(), undefined, "a manual pick clears the role label");
  await restore();
  assert.deepEqual(h.models, ["builder"], "no restore over the user's choice");
}));


test("custom profile role config reloads from isolated global and project files", withAgentDir(async () => {
  const project = mkdtempSync(join(tmpdir(), "pi-jar-profile-restart-"));
  try {
    const h = harness();
    h.manager.load(project, { version: 2, roles: { default: "p/initial" } }, "profile-abc12345");
    h.manager.update("default", "p/global-custom", "global");
    h.manager.update("plan", "p/project-custom", "project");
    const restarted = harness();
    restarted.manager.load(project, { version: 2, roles: { default: "p/stale-seed" } }, "profile-abc12345");
    assert.equal(restarted.manager.get("default")?.model, "global-custom");
    assert.equal(restarted.manager.get("plan")?.model, "project-custom");
  } finally { rmSync(project, { recursive: true, force: true }); }
}));

test("stale temporary restore after profile switch preserves new profile active role", withAgentDir(async () => {
  const h = harness();
  h.manager.update("advisor", "p/auditor");
  const restore = await h.manager.activateTemporary("advisor", h.ctx);
  h.manager.invalidateTemporaryRestores();
  h.manager.update("default", "p/new-profile");
  await h.manager.activate("default", h.ctx, true);
  assert.equal(h.manager.activeRole(), "default");
  const modelCount = h.models.length;
  await restore();
  assert.equal(h.models.length, modelCount, "stale restore does not reset prior model");
  assert.equal(h.manager.activeRole(), "default", "stale restore does not clear new role status");
}));

test("role storage refuses unsafe profile IDs", withAgentDir(async (directory) => {
  const h = harness();
  assert.throws(() => h.manager.load(directory, { version: 2, roles: {} }, "../escape"), /Invalid profile ID/);
}));

test("profile project role files are isolated while Default uses legacy project file", withAgentDir(async () => {
  const project = mkdtempSync(join(tmpdir(), "pi-jar-profile-project-"));
  try {
    mkdirSync(join(project, ".pi", "pi-jar-profiles"), { recursive: true });
    writeFileSync(join(project, ".pi", "pi-jar-roles.json"), JSON.stringify({ version: 2, roles: { plan: "p/default" } }));
    writeFileSync(join(project, ".pi", "pi-jar-profiles", "profile-a1-roles.json"), JSON.stringify({ version: 2, roles: { plan: "p/a" } }));
    const h = harness();
    h.manager.load(project, { version: 2, roles: {} }, "default");
    assert.equal(h.manager.get("plan")?.model, "default");
    h.manager.load(project, { version: 2, roles: {} }, "profile-a1");
    assert.equal(h.manager.get("plan")?.model, "a");
    h.manager.load(project, { version: 2, roles: {} }, "profile-b2");
    assert.equal(h.manager.get("plan"), undefined);
    h.manager.update("plan", "p/b", "project");
    assert.ok(readFileSync(join(project, ".pi", "pi-jar-profiles", "profile-b2-roles.json"), "utf8").includes("p/b"));
    assert.equal(h.manager.activeProfileId(), "profile-b2");
  } finally { rmSync(project, { recursive: true, force: true }); }
}));

test("role activation falls back to the next configured model when the primary is unavailable", withAgentDir(async () => {
  const h = harness();
  h.manager.update("scout", "p/expensive:low");
  h.manager.updateFallbacks("scout", ["p/cheap:minimal"]);
  (h.ctx.modelRegistry as unknown as { find(provider: string, id: string): unknown }).find = (_provider, id) =>
    id === "expensive" ? undefined : { provider: "p", id };
  assert.equal(await h.manager.activate("scout", h.ctx), true);
  assert.deepEqual(h.models, ["cheap"]);
  assert.deepEqual(h.thinking, ["minimal"]);
  assert.deepEqual(h.manager.resolveCandidates("scout").map((item) => item.model), ["expensive", "cheap"]);
}));

test("scout and reviewer on the main model warn only when a cheaper model is available", withAgentDir(async () => {
  const h = harness();
  const model = (id: string, price: number) => ({ provider: "p", id, cost: { input: price, output: price * 5, cacheRead: 0, cacheWrite: 0 } });
  const big = model("big", 15);
  const small = model("small", 1);
  const on = (main: typeof big | undefined) => ({ ...h.ctx, model: main, modelRegistry: { ...h.ctx.modelRegistry, getAvailable: () => [big, small] } }) as never;
  assert.deepEqual(premiumRoleWarnings(h.manager, on(big)), [
    "⚠ scout subagents run on the main model p/big; use a mini/haiku-class model: /roles set scout provider/model",
    "⚠ reviewer subagents run on the main model p/big; use a mini/haiku-class model: /roles set reviewer provider/model"
  ], "unassigned roles follow the main model");
  h.manager.update("smol", "p/small");
  h.manager.update("scout", "@smol");
  h.manager.update("reviewer", "p/big:high");
  assert.deepEqual(premiumRoleWarnings(h.manager, on(big)),
    ["⚠ reviewer subagents run on the main model p/big; use a mini/haiku-class model: /roles set reviewer @smol"],
    "a cheap scout is fine; an explicit main-model reviewer still warns, and the fix names the economical Fast role");
  h.manager.update("default", "p/missing");
  h.manager.update("reviewer", "p/also-missing");
  assert.equal(premiumRoleWarnings(h.manager, on(big)).length, 1, "unavailable targets fall back to the main model, as jar_delegate does");
  assert.deepEqual(premiumRoleWarnings(h.manager, on(small)), [], "an economical main model needs no warning");
  assert.deepEqual(premiumRoleWarnings(h.manager, on(undefined)), [], "no main model, no claim");
  await h.commands.get("roles")!("list", on(big));
  assert.match(h.notices.at(-1)!, /\n⚠ reviewer subagents run on the main model p\/big/, "/roles list shows the warning");
}));

test("temporary workflow roles expose inherited, unavailable, and actual fallback effort", withAgentDir(async () => {
  const h = harness();
  const ctx = { ...h.ctx, model: { provider: "p", id: "current" },
    modelRegistry: { ...h.ctx.modelRegistry, find: (_provider: string, id: string) => id === "fallback" ? { provider: "p", id } : undefined }
  } as unknown as ExtensionContext;
  const inherited = await h.manager.activateTemporaryWithResult("advisor", ctx);
  assert.deepEqual({ ...inherited, restore: undefined }, {
    outcome: "inherited", role: "advisor", provider: "p", model: "current", thinking: "off", restore: undefined
  });
  h.manager.update("advisor", "p/missing:high");
  const unavailable = await h.manager.activateTemporaryWithResult("advisor", ctx);
  assert.equal(unavailable.outcome, "unavailable");
  assert.equal(unavailable.model, "current");
  assert.equal(unavailable.thinking, "off");
  h.manager.updateFallbacks("advisor", ["p/fallback:minimal"]);
  const applied = await h.manager.activateTemporaryWithResult("advisor", ctx);
  assert.deepEqual({ ...applied, restore: undefined }, {
    outcome: "applied", role: "advisor", provider: "p", model: "fallback", thinking: "minimal", fallbackIndex: 1, restore: undefined
  });
  await applied.restore();
  assert.deepEqual(h.models, ["fallback", "current"]);
  assert.deepEqual(h.thinking, ["minimal", "off"]);
}));
