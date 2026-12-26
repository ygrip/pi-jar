import assert from "node:assert/strict";
import test from "node:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  createAssistantMessageEventStream, normalizeContext,
  type Api, type AssistantMessage, type Model, type Provider, type SimpleStreamOptions, type TranscriptContext
} from "@earendil-works/pi-ai";
import { AccountContinuity } from "../src/account-continuity.ts";
import { AccountStore } from "../src/account-store.ts";
import { AccountRouter, classifyAccountQuota, remainingQuota } from "../src/account-router.ts";
import { Accounts, inheritedAccountRouting } from "../src/accounts.ts";
import { ACCOUNT_ROUTING_ENV, unsafeAccountRouting, type AccountRoutingSettings } from "../src/account-settings.ts";
import { openAccountHub } from "../src/account-hub.ts";
import { openAccountManager } from "../src/account-ui.ts";
import { openJarSettings } from "../src/settings-ui.ts";
import { defaultVisualSettings } from "../src/settings.ts";
import { activeQuota, QUOTA_TTL_MS } from "../src/quota.ts";

const mockTheme = { fg: (_color: string, text: string) => text };
const mockTui = { requestRender() {}, terminal: { rows: 24 } };

const openaiModel: Model<Api> = {
  id: "gpt-test", name: "GPT Test", provider: "openai", api: "openai-responses",
  baseUrl: "https://example.invalid", reasoning: true, input: ["text"],
  contextWindow: 10000, maxTokens: 1000,
  cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }
};

const codexModel: Model<Api> = {
  id: "codex-test", name: "Codex Test", provider: "openai-codex", api: "openai-codex-responses",
  baseUrl: "https://example.invalid", reasoning: true, input: ["text"],
  contextWindow: 10000, maxTokens: 1000,
  cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }
};

const anthropicModel: Model<Api> = {
  id: "claude-test", name: "Claude Test", provider: "anthropic", api: "anthropic-messages",
  baseUrl: "https://example.invalid", reasoning: true, input: ["text"],
  contextWindow: 10000, maxTokens: 1000,
  cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }
};

function makeEnvFixture(t: test.TestContext, prefix: string) {
  const directory = mkdtempSync(join(tmpdir(), `jar-${prefix}-`));
  const envA = `JAR_${prefix.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_A`;
  const envB = `JAR_${prefix.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_B`;
  process.env[envA] = "secret-key-a";
  process.env[envB] = "secret-key-b";
  t.after(() => {
    rmSync(directory, { recursive: true, force: true });
    delete process.env[envA];
    delete process.env[envB];
  });
  const store = new AccountStore(directory);
  for (const [name, env] of [["a", envA], ["b", envB]] as const) {
    store.reserve(name);
    store.save({ version: 1, name, provider: "openai", auth: "env", env });
  }
  let seq = 0;
  const dispatched: Array<{ key?: string; wire?: string; context: TranscriptContext }> = [];
  let fail429 = false;
  const provider: Provider = {
    id: "openai", name: "OpenAI",
    auth: { apiKey: { name: "key", resolve: async () => ({ auth: { apiKey: "native-key" } }) } },
    getModels: () => [openaiModel],
    stream: (m, c, o) => provider.streamSimple(m, c, o as SimpleStreamOptions),
    streamSimple: (m, c, o) => {
      dispatched.push({ key: o?.apiKey, wire: o?.sessionId, context: c });
      const stream = createAssistantMessageEventStream();
      void (async () => {
        if (fail429) {
          await o?.onResponse?.({ status: 429, headers: { "retry-after": "60" } }, m);
          stream.push({
            type: "error", reason: "error",
            error: {
              role: "assistant", provider: m.provider, api: m.api, model: m.id,
              content: [], stopReason: "error", timestamp: ++seq,
              usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
            }
          });
          stream.end();
          return;
        }
        const n = ++seq;
        const answer: AssistantMessage = {
          role: "assistant", provider: m.provider, api: m.api, model: m.id,
          timestamp: n, responseId: `resp_${n}`, stopReason: "stop",
          content: [
            { type: "thinking", thinking: "", thinkingSignature: `sig_${n}` },
            { type: "text", text: `reply-${n}`, textSignature: `txt_${n}` },
            { type: "toolCall", id: `call_${n}|fc_${n}`, name: "read", arguments: { file: "a.ts" } }
          ],
          usage: { input: 5, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 7, cost: { input: 0.01, output: 0.01, cacheRead: 0, cacheWrite: 0, total: 0.02 } }
        };
        stream.push({ type: "start", partial: answer });
        stream.push({ type: "done", reason: "stop", message: answer });
        stream.end();
      })();
      return stream;
    }
  };
  return { directory, store, provider, dispatched, envA, envB, setFail429: (v: boolean) => { fail429 = v; } };
}

// ============================================================================
// Issue #36: Bound-session switching, portable transition, CAS fence
// ============================================================================

test("#36: portable transition A->B->A strips foreign state, preserves transcript, and honors decline/allowlist/removed/CAS", async t => {
  const f = makeEnvFixture(t, "issue36");
  let policy: AccountRoutingSettings = { mode: "sticky", accounts: [] };
  const registered = new Map<string, Provider>();
  const statuses = new Map<string, string | undefined>();
  const notices: string[] = [];
  let idle = true;
  let confirmResult = false;
  let confirmBody = "";
  const ctx = {
    isIdle: () => idle,
    hasUI: true,
    mode: "tui",
    model: openaiModel,
    sessionManager: { getSessionId: () => "sess-1", getEntries: () => [] },
    modelRegistry: {
      getAll: () => [openaiModel],
      getProvider: (id: string) => id === "openai" ? f.provider : undefined,
      refresh: async () => ({ errors: new Map(), aborted: false })
    },
    ui: {
      notify: (msg: string) => notices.push(msg),
      setStatus: (key: string, value: string | undefined) => statuses.set(key, value),
      confirm: async (_title: string, body: string) => { confirmBody = body; return confirmResult; }
    }
  };
  const accounts = new Accounts(
    { registerProvider: (p: Provider) => registered.set(p.id, p) } as never,
    () => policy,
    next => { policy = next; },
    f.directory
  );
  await accounts.ready(ctx as never);
  const wrapped = registered.get("openai")!;

  // Turn 1 binds sess-1 to account "a".
  const ctx1 = normalizeContext({ messages: [{ role: "user", content: "start", timestamp: 1 }] });
  const r1 = await wrapped.streamSimple(openaiModel, ctx1, { sessionId: "sess-1" }).result();
  assert.equal(r1.stopReason, "stop");
  assert.equal(f.dispatched.at(-1)?.key, "secret-key-a");
  assert.equal(accounts.store.continuity.binding("openai", "sess-1")?.account, "a");
  assert.equal(statuses.get("pi-jar.account"), "account:a");

  // Direct non-interactive pin to B must refuse without creating a conflicting pin.
  assert.throws(() => accounts.pin("openai", "b", ctx as never), /Current session is bound to openai\/a/);
  assert.equal(policy.pinned, undefined);
  assert.equal(accounts.store.continuity.binding("openai", "sess-1")?.account, "a");

  // Declining portable handoff mutates neither binding nor policy.
  confirmResult = false;
  await accounts.command("handoff openai b portable", ctx as never);
  assert.match(confirmBody, /ordinary conversation text and completed tool results/);
  assert.equal(policy.pinned, undefined);
  assert.equal(accounts.store.continuity.binding("openai", "sess-1")?.account, "a");

  // Busy session refuses portable transition.
  confirmResult = true;
  idle = false;
  await assert.rejects(() => accounts.command("handoff openai b portable", ctx as never), /Wait until the current model request finishes/);
  idle = true;

  // Excluded account refuses portable transition.
  policy = { mode: "sticky", accounts: ["a"] };
  await assert.rejects(() => accounts.command("handoff openai b portable", ctx as never), /excluded by this profile's allowlist/);
  policy = { mode: "sticky", accounts: [] };

  // Approved portable handoff A -> B transitions binding (rev 1), pins B, and clears footer marker until dispatch.
  await accounts.command("handoff openai b portable", ctx as never);
  const bindingB = accounts.store.continuity.binding("openai", "sess-1");
  assert.equal(bindingB?.account, "b");
  assert.equal(bindingB?.revision, 1);
  assert.equal(policy.pinned?.openai, "b");
  assert.equal(statuses.get("pi-jar.account"), undefined, "do not claim B dispatched before actual dispatch");

  // Next request in the SAME session dispatches through B with portable history (foreign sig/responseId stripped, tool IDs remapped).
  const savedHistory = normalizeContext({
    messages: [
      { role: "user", content: "start", timestamp: 1 },
      r1,
      { role: "toolResult", toolCallId: "call_1|fc_1", toolName: "read", isError: false, timestamp: 2, content: [{ type: "text", text: "file-data" }] },
      { role: "user", content: "continue on b", timestamp: 3 }
    ]
  });
  const savedBefore = JSON.stringify(savedHistory);
  const r2 = await wrapped.streamSimple(openaiModel, savedHistory, { sessionId: "sess-1" }).result();
  assert.equal(r2.stopReason, "stop");
  assert.equal(f.dispatched.at(-1)?.key, "secret-key-b");
  assert.notEqual(f.dispatched[0]?.wire, f.dispatched[1]?.wire, "wire session IDs are isolated across accounts");
  const sentToB = JSON.stringify(f.dispatched.at(-1)?.context);
  assert.match(sentToB, /reply-1/);
  assert.match(sentToB, /file-data/);
  assert.doesNotMatch(sentToB, /sig_1|txt_1|resp_1|fc_1/, "foreign reasoning/signatures/responseId/item IDs stripped");
  assert.equal(JSON.stringify(savedHistory), savedBefore, "saved transcript was not mutated");

  // Transition back B -> A: A's original message keeps verified state, B's message becomes portable.
  await accounts.command("handoff openai a portable", ctx as never);
  assert.equal(accounts.store.continuity.binding("openai", "sess-1")?.account, "a");
  assert.equal(accounts.store.continuity.binding("openai", "sess-1")?.revision, 2);
  const historyForA = normalizeContext({ messages: [...savedHistory.messages, r2] });
  const r3 = await wrapped.streamSimple(openaiModel, historyForA, { sessionId: "sess-1" }).result();
  assert.equal(r3.stopReason, "stop");
  assert.equal(f.dispatched.at(-1)?.key, "secret-key-a");
  const sentBackToA = JSON.stringify(f.dispatched.at(-1)?.context);
  assert.match(sentBackToA, /sig_1/, "A's own verified message replays on A");
  assert.doesNotMatch(sentBackToA, /sig_2|resp_2|fc_2/, "B's foreign state is stripped on A");

  // Concurrent CAS revision mismatch aborts safely without mutating binding.
  const otherProcess = new AccountContinuity(accounts.store.root);
  assert.throws(
    () => otherProcess.transition("openai", "sess-1", "a", "b", 0),
    /changed concurrently/
  );
  assert.equal(accounts.store.continuity.binding("openai", "sess-1")?.account, "a");

  // Switching to native mode preserves binding on disk; returning to routed mode still respects binding.
  policy = { mode: "off", accounts: [] };
  await accounts.ready(ctx as never);
  const nativeRes = await wrapped.streamSimple(openaiModel, historyForA, { sessionId: "sess-1", apiKey: "native-key" }).result();
  assert.equal(nativeRes.stopReason, "stop");
  assert.equal(f.dispatched.at(-1)?.key, "native-key");
  assert.equal(accounts.store.continuity.binding("openai", "sess-1")?.account, "a");

  // Resumed session with removed bound account: routing explains the issue and portable transition to B recovers it!
  policy = { mode: "sticky", accounts: [] };
  await accounts.remove("a", ctx as never);
  const failedRemoved = await wrapped.streamSimple(openaiModel, ctx1, { sessionId: "sess-1" }).result();
  assert.equal(failedRemoved.stopReason, "error");
  assert.match(failedRemoved.errorMessage ?? "", /bound session account is no longer configured/);
  await accounts.command("handoff openai b portable", ctx as never);
  assert.equal(accounts.store.continuity.binding("openai", "sess-1")?.account, "b");
  const recovered = await wrapped.streamSimple(openaiModel, ctx1, { sessionId: "sess-1" }).result();
  assert.equal(recovered.stopReason, "stop");
  assert.equal(f.dispatched.at(-1)?.key, "secret-key-b");
});

test("#36: interactive guided switchAccount offers stay, portable history, or fresh session", async t => {
  const f = makeEnvFixture(t, "issue36ui");
  let policy: AccountRoutingSettings = { mode: "sticky", accounts: [] };
  const accounts = new Accounts({ registerProvider() {} } as never, () => policy, next => { policy = next; }, f.directory);
  const accA = accounts.store.list().find(item => item.name === "a")!;
  accounts.store.continuity.authorize(accA, accounts.store.health("a").credentialGeneration, openaiModel, normalizeContext({ messages: [] }), { sessionId: "s-ui", apiKey: "secret-key-a" });
  accounts.store.currentSession = () => ({ id: "s-ui", hasHistory: () => true });

  let choiceIndex = 0; // Stay
  let confirmed = true;
  let newSessions = 0;
  const ctx = {
    isIdle: () => true, hasUI: true, mode: "tui",
    newSession: async (opts: { withSession?: (c: unknown) => Promise<void> }) => {
      newSessions++;
      const fresh = { isIdle: () => true, hasUI: true, mode: "tui", ui: { notify() {}, setStatus() {} } };
      accounts.store.currentSession = () => ({ id: "s-fresh", hasHistory: () => false });
      await opts.withSession?.(fresh);
      return { cancelled: false };
    },
    ui: {
      notify() {}, setStatus() {},
      confirm: async () => confirmed,
      custom: async (factory: Function) => new Promise(resolve => {
        const view = factory(mockTui, mockTheme, {}, resolve);
        view.render(90);
        for (let i = 0; i < choiceIndex; i++) view.handleInput("\x1b[B");
        view.handleInput("\r");
      })
    }
  };

  // Option 0: Stay -> no changes
  choiceIndex = 0;
  await accounts.switchAccount("openai", "b", ctx as never);
  assert.equal(policy.pinned, undefined);
  assert.equal(accounts.store.continuity.binding("openai", "s-ui")?.account, "a");

  // Option 1: Portable transition -> updates binding and pin
  choiceIndex = 1;
  await accounts.switchAccount("openai", "b", ctx as never);
  assert.equal((policy as AccountRoutingSettings).pinned?.openai, "b");
  assert.equal(accounts.store.continuity.binding("openai", "s-ui")?.account, "b");

  // Option 2: Fresh private session -> starts blank session on A
  choiceIndex = 2;
  await accounts.switchAccount("openai", "a", ctx as never);
  assert.equal(newSessions, 1);
  assert.equal((policy as AccountRoutingSettings).pinned?.openai, "a");
  assert.equal(accounts.store.continuity.binding("openai", "s-ui")?.account, "b", "original session binding stays untouched");
});

// ============================================================================
// Issue #37: Automatic selection vs affinity vs 429 retry & native/off UI
// ============================================================================

test("#37: round-robin rotates new sessions while keeping bound session affinity; 429 records cooldown without failover; UI distinguishes off from automatic", async t => {
  const f = makeEnvFixture(t, "issue37");
  const router = new AccountRouter(f.store, () => ({ mode: "round-robin", accounts: [] }));
  const wrapped = router.wrap(f.provider);
  const c = normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 1 }] });

  // Session 1 stays on A across turns; Session 2 rotates to B.
  assert.equal((await wrapped.streamSimple(openaiModel, c, { sessionId: "s1" }).result()).stopReason, "stop");
  assert.equal((await wrapped.streamSimple(openaiModel, c, { sessionId: "s1" }).result()).stopReason, "stop");
  assert.equal((await wrapped.streamSimple(openaiModel, c, { sessionId: "s2" }).result()).stopReason, "stop");
  assert.deepEqual(f.dispatched.map(d => d.key), ["secret-key-a", "secret-key-a", "secret-key-b"]);

  // Clean 429 records cooldown on A and returns clear error without failing over to B.
  f.setFail429(true);
  const limited = await wrapped.streamSimple(openaiModel, c, { sessionId: "s1" }).result();
  assert.equal(limited.stopReason, "error");
  assert.match(limited.errorMessage ?? "", /Automatic cross-account 429 failover is disabled/);
  assert.ok((f.store.health("a").blockedUntil ?? 0) > Date.now());
  assert.equal(f.dispatched.length, 4, "no cross-account replay attempt occurred");

  // Hub distinguishes Native Pi auth (routing off) from Automatic selection.
  const hubAccounts = {
    store: { list: () => [{ version: 1, name: "a", provider: "openai", auth: "env" }], hasCredentials: () => true },
    router: { status: () => [] },
    policy: () => ({ mode: "off", accounts: [] })
  };
  const hubCtx = {
    hasUI: true, mode: "tui", model: { provider: "openai" },
    modelRegistry: { getAll: () => [{ provider: "openai" }], getProvider: () => ({ id: "openai", name: "OpenAI" }) },
    ui: { custom: async (factory: Function) => new Promise(resolve => {
      const view = factory(mockTui, mockTheme, {}, resolve);
      const rendered = view.render(100).join("\n");
      assert.match(rendered, /Native Pi auth · routing off/);
      assert.doesNotMatch(rendered, /Automatic selection · off/);
      view.handleInput("\x1b");
    }) }
  };
  await openAccountHub(hubCtx as never, hubAccounts as never);

  // Switch dialog never claims automatic mode preserves 429 failover.
  let switchText = "";
  const uiAccounts = {
    store: { list: () => [{ version: 1, name: "a", provider: "openai", auth: "env" }], hasCredentials: () => true },
    router: { status: () => [] },
    policy: () => ({ mode: "sticky", accounts: [] }),
    pin() {}
  };
  let step = 0;
  const uiCtx = {
    hasUI: true, mode: "tui", model: { provider: "openai" },
    modelRegistry: { getAll: () => [{ provider: "openai" }], getProvider: () => ({ id: "openai", name: "OpenAI" }) },
    ui: { notify() {}, custom: async (factory: Function) => new Promise(resolve => {
      const view = factory(mockTui, mockTheme, {}, resolve);
      const out = view.render(100).join("\n");
      if (step === 0) view.handleInput("s");
      else if (step === 1) { switchText = out; view.handleInput("\x1b"); }
      else view.handleInput("\x1b");
      step++;
    }) }
  };
  await openAccountManager(uiCtx as never, uiAccounts as never);
  assert.doesNotMatch(switchText, /preserves same-provider 429 failover/i);
  assert.match(switchText, /do not fail over on 429/i);
});

// ============================================================================
// Issue #38: Corrupt per-account health cache isolation and locked repair
// ============================================================================

test("#38: corrupt/malformed/inaccessible health cache isolates broken account without blocking healthy pool or status list", async t => {
  const f = makeEnvFixture(t, "issue38");
  const healthA = join(f.store.root, "a", "health.json");
  const authA = join(f.store.root, "a", "auth.json");
  writeFileSync(authA, JSON.stringify({ kept: true }), { mode: 0o600 });

  for (const [label, payload] of [
    ["invalid JSON", "{not valid json"],
    ["JSON array", "[]"],
    ["wrong blockedUntil type", JSON.stringify({ blockedUntil: "tomorrow" })],
    ["wrong quota type", JSON.stringify({ quota: ["bad"] })]
  ] as const) {
    writeFileSync(healthA, payload, { mode: 0o600 });
    const router = new AccountRouter(f.store, () => ({ mode: "sticky", accounts: [] }));
    const wrapped = router.wrap(f.provider);
    const res = await wrapped.streamSimple(openaiModel, normalizeContext({ messages: [] })).result();
    assert.equal(res.stopReason, "stop", `${label}: healthy account B still serves unbound request`);
    assert.equal(f.dispatched.at(-1)?.key, "secret-key-b");

    // Status enumeration does not throw and isolates A.
    const list = router.status();
    assert.equal(list.length, 2);
    assert.equal(list.find(item => item.name === "a")?.quotaState, "health-error");
    assert.equal(list.find(item => item.name === "b")?.quotaState, "unknown");

    // Explicit pin to broken A fails with repair guidance.
    const pinnedRouter = new AccountRouter(f.store, () => ({ mode: "sticky", accounts: [], pinned: { openai: "a" } }));
    const pinnedRes = await pinnedRouter.wrap(f.provider).streamSimple(openaiModel, normalizeContext({ messages: [] })).result();
    assert.equal(pinnedRes.stopReason, "error");
    assert.match(pinnedRes.errorMessage ?? "", /a:.*repair a/);
  }

  // Bound session on A fails closed with repair/handoff guidance and never falls back to B or native.
  writeFileSync(healthA, JSON.stringify({ credentialGeneration: "gen-a" }), { mode: 0o600 });
  const accA = f.store.list().find(item => item.name === "a")!;
  f.store.continuity.authorize(accA, "gen-a", openaiModel, normalizeContext({ messages: [] }), { sessionId: "bound-a", apiKey: "secret-key-a" });
  writeFileSync(healthA, "{corrupt", { mode: 0o600 });
  const boundRouter = new AccountRouter(f.store, () => ({ mode: "sticky", accounts: [] }));
  const boundRes = await boundRouter.wrap(f.provider).streamSimple(openaiModel, normalizeContext({ messages: [] }), { sessionId: "bound-a" }).result();
  assert.equal(boundRes.stopReason, "error");
  assert.match(boundRes.errorMessage ?? "", /repair a.*handoff/);

  // Locked repair replaces corrupt health with a new credentialGeneration while keeping auth & continuity intact.
  const repaired = f.store.repairHealth("a");
  assert.ok(repaired.credentialGeneration);
  assert.notEqual(repaired.credentialGeneration, "gen-a");
  assert.equal(readFileSync(authA, "utf8"), JSON.stringify({ kept: true }), "auth.json untouched");
  assert.equal(f.store.continuity.binding("openai", "bound-a")?.account, "a", "continuity untouched");

  // Repair preserves valid health including an active cooldown.
  const cooldownUntil = Date.now() + 120_000;
  f.store.saveHealth("a", { credentialGeneration: "gen-cd", blockedUntil: cooldownUntil });
  const preserved = f.store.repairHealth("a");
  assert.equal(preserved.blockedUntil, cooldownUntil);
  assert.equal(preserved.credentialGeneration, "gen-cd");

  // Unsafe permissions / symlink are isolated and refused by repairHealth.
  if (process.platform !== "win32") {
    chmodSync(healthA, 0o644);
    assert.equal(f.store.readHealth("a").ok, false);
    assert.throws(() => f.store.repairHealth("a"), /private/);
    chmodSync(healthA, 0o600);
    rmSync(healthA);
    symlinkSync(authA, healthA);
    assert.equal(f.store.readHealth("a").ok, false);
    assert.throws(() => f.store.repairHealth("a"), /not links/);
  }
});

// ============================================================================
// Issue #39: Lazy runtime initialization & zero unhandled rejections
// ============================================================================

test("#39: unused or failing candidate runtime never triggers unhandledRejection", async t => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));

  const f = makeEnvFixture(t, "issue39");
  const initCalls: string[] = [];
  const originalModels = f.store.models.bind(f.store);

  // Case 1: Preferred A is healthy, secondary B rejects -> B is never even initialized for non-OAuth!
  f.store.models = (account, provider) => {
    initCalls.push(account.name);
    if (account.name === "b") return Promise.reject(new Error("simulated secondary runtime crash"));
    return originalModels(account, provider);
  };
  const router1 = new AccountRouter(f.store, () => ({ mode: "sticky", accounts: [] }));
  const res1 = await router1.wrap(f.provider).streamSimple(openaiModel, normalizeContext({ messages: [] })).result();
  assert.equal(res1.stopReason, "stop");
  assert.deepEqual(initCalls, ["a"], "unused candidate B was never eagerly initialized");

  // Case 2: Preferred A rejects before selection -> isolates A and selects healthy B with zero unhandled rejections.
  f.store.models = (account, provider) => {
    initCalls.push(account.name);
    if (account.name === "a") return Promise.reject(new Error("simulated preferred runtime crash"));
    return originalModels(account, provider);
  };
  const router2 = new AccountRouter(f.store, () => ({ mode: "sticky", accounts: [] }));
  const res2 = await router2.wrap(f.provider).streamSimple(openaiModel, normalizeContext({ messages: [] })).result();
  assert.equal(res2.stopReason, "stop");
  assert.equal(f.dispatched.at(-1)?.key, "secret-key-b");

  // Case 3: OAuth secondary candidate rejects during background quota probe while preferred A succeeds.
  const oauthDefs = ["a", "b"].map(name => ({ version: 1 as const, name, provider: "openai-codex", auth: "oauth" as const }));
  const fakeOAuthStore = {
    list: () => oauthDefs,
    hasCredentials: () => true,
    health: () => ({ credentialGeneration: "g" }),
    readHealth: () => ({ ok: true as const, health: { credentialGeneration: "g" } }),
    updateHealth: (_name: string, change: (h: object) => object) => change({ credentialGeneration: "g" }),
    ensureCredentialGeneration: () => {},
    models: (account: { name: string }) => {
      if (account.name === "b") return Promise.reject(new Error("secondary oauth runtime failure"));
      return Promise.resolve({
        getAuth: async () => ({ auth: { apiKey: "tok-a" }, source: "oauth" }),
        getAllAvailable: async () => [codexModel],
        streamSimple: () => {
          const s = createAssistantMessageEventStream();
          s.push({
            type: "done", reason: "stop",
            message: {
              role: "assistant", provider: codexModel.provider, api: codexModel.api, model: codexModel.id,
              content: [{ type: "text", text: "ok" }], stopReason: "stop", timestamp: 1,
              usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
            }
          });
          s.end();
          return s;
        }
      });
    },
    continuityOptions: (_p: string, o: SimpleStreamOptions | undefined) => o,
    continuity: { binding: () => undefined, hasRoutedHistory: () => false }
  } as unknown as AccountStore;
  const codexProvider: Provider = {
    id: "openai-codex", name: "Codex", auth: { oauth: {} as Provider["auth"]["oauth"] },
    getModels: () => [codexModel],
    stream: () => { throw new Error("unused"); },
    streamSimple: () => { throw new Error("unused"); }
  };
  const router3 = new AccountRouter(fakeOAuthStore, () => ({ mode: "sticky", accounts: [] }), Date.now, async (_p, getAuth) => {
    await getAuth("openai-codex");
    return { fiveHour: { used: 10 } };
  });
  const res3 = await router3.wrap(codexProvider).streamSimple(codexModel, normalizeContext({ messages: [] })).result();
  assert.equal(res3.stopReason, "stop");
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.deepEqual(unhandled, [], "zero unhandled rejections from unused or rejected candidate runtimes");
});

// ============================================================================
// Issue #40: Stale exhausted quota without reset time, revalidation, cooldowns
// ============================================================================

test("#40: distinguishes stale reset-less exhaustion, active zero, cooldown, differing windows, and recovers on refresh", async t => {
  const directory = mkdtempSync(join(tmpdir(), "jar-issue40-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = new AccountStore(directory);
  store.reserve("a");
  store.save({ version: 1, name: "a", provider: "openai-codex", auth: "oauth" });
  const authPath = join(store.root, "a", "auth.json");
  writeFileSync(authPath, JSON.stringify({
    "openai-codex": { type: "oauth", access: "tok-a", refresh: "ref-a", expires: Date.now() + 3600_000 }
  }), { mode: 0o600 });

  let clock = 1_000_000;
  let usageMode: "fail" | "available" | "zero" = "fail";
  let providerCalls = 0;
  const provider: Provider = {
    id: "openai-codex", name: "Codex",
    auth: { oauth: { name: "OAuth", login: async () => { throw new Error("unused"); }, refresh: async c => c, toAuth: async c => ({ apiKey: c.access }) } },
    getModels: () => [codexModel],
    stream: (m, c, o) => provider.streamSimple(m, c, o as SimpleStreamOptions),
    streamSimple: (m) => {
      providerCalls++;
      const s = createAssistantMessageEventStream();
      s.push({
        type: "done", reason: "stop",
        message: {
          role: "assistant", provider: m.provider, api: m.api, model: m.id,
          content: [{ type: "text", text: "ok" }], stopReason: "stop", timestamp: clock,
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
        }
      });
      s.end();
      return s;
    }
  };
  const fetcher = async () => {
    if (usageMode === "fail") throw new Error("usage outage");
    if (usageMode === "zero") return { fiveHour: { used: 100 } };
    return { fiveHour: { used: 20, resetsAt: clock + 3_600_000 } };
  };

  // Seed stale 100%-used snapshot with null/malformed resetsAt well past 5-min TTL.
  const gen = store.health("a").credentialGeneration!;
  writeFileSync(join(store.root, "a", "health.json"), JSON.stringify({
    credentialGeneration: gen,
    checkedAt: clock - QUOTA_TTL_MS - 60_000,
    quota: { fiveHour: { used: 100, resetsAt: null } }
  }), { mode: 0o600 });

  // Null/malformed resetsAt is stripped; activeQuota drops stale reset-less windows when checkedAt is supplied.
  assert.equal(store.health("a").quota?.fiveHour?.resetsAt, undefined);
  assert.equal(activeQuota(store.health("a").quota, clock, store.health("a").checkedAt), undefined);
  assert.equal(remainingQuota(store.health("a").quota, clock, store.health("a").checkedAt), undefined);

  const router = new AccountRouter(store, () => ({ mode: "sticky", accounts: [] }), () => clock, fetcher, 200);
  const wrapped = router.wrap(provider);

  // During usage endpoint outage: does NOT ignore limits, does NOT claim "until its window resets", reports stale-exhausted + lookup failed.
  const outageRes = await wrapped.streamSimple(codexModel, normalizeContext({ messages: [] })).result();
  assert.equal(outageRes.stopReason, "error");
  assert.match(outageRes.errorMessage ?? "", /stale exhausted quota \(reset time unknown\) and usage lookup failed/);
  assert.doesNotMatch(outageRes.errorMessage ?? "", /until its window resets/);
  assert.equal(router.status()[0]?.quotaState, "stale-exhausted");
  assert.equal(providerCalls, 0);

  // When usage endpoint recovers, explicit refresh reconciles fresh authoritative data and recovers account without deleting credentials.
  usageMode = "available";
  const reports = await router.refreshQuotaNow("openai-codex", provider);
  assert.equal(reports[0]?.ok, true);
  assert.equal(router.status()[0]?.quotaState, "ok");
  assert.equal(router.status()[0]?.remaining, 80);
  const okRes = await wrapped.streamSimple(codexModel, normalizeContext({ messages: [] })).result();
  assert.equal(okRes.stopReason, "stop");
  assert.equal(providerCalls, 1);

  // Fresh 100% without resetsAt is classified as confirmed active zero (exhausted), not stale-exhausted.
  store.saveHealth("a", { credentialGeneration: gen, checkedAt: clock, quota: { fiveHour: { used: 100 } } });
  const freshZero = classifyAccountQuota(store.health("a"), clock);
  assert.equal(freshZero.state, "exhausted");
  assert.equal(freshZero.activeZeroResetKnown, false);
  const freshZeroRes = await wrapped.streamSimple(codexModel, normalizeContext({ messages: [] })).result();
  assert.equal(freshZeroRes.stopReason, "error");
  assert.match(freshZeroRes.errorMessage ?? "", /quota exhausted \(reset time unknown\)/);

  // Confirmed future resetsAt > now stays exhausted even past 5-min TTL!
  store.saveHealth("a", { credentialGeneration: gen, checkedAt: clock - QUOTA_TTL_MS - 10_000, quota: { week: { used: 100, resetsAt: clock + 60_000 } } });
  assert.equal(classifyAccountQuota(store.health("a"), clock).state, "exhausted");
  assert.equal(classifyAccountQuota(store.health("a"), clock).activeZeroResetKnown, true);

  // Differing 5h/weekly windows: expired 5h + available weekly => eligible; expired 5h + exhausted weekly => exhausted.
  store.saveHealth("a", {
    credentialGeneration: gen, checkedAt: clock,
    quota: { fiveHour: { used: 100, resetsAt: clock - 1 }, week: { used: 30, resetsAt: clock + 60_000 } }
  });
  assert.equal(classifyAccountQuota(store.health("a"), clock).state, "ok");
  assert.equal(classifyAccountQuota(store.health("a"), clock).remaining, 70);

  store.saveHealth("a", {
    credentialGeneration: gen, checkedAt: clock,
    quota: { fiveHour: { used: 100, resetsAt: clock - 1 }, week: { used: 100, resetsAt: clock + 60_000 } }
  });
  assert.equal(classifyAccountQuota(store.health("a"), clock).state, "exhausted");

  // Explicit provider 429 cooldown is always preserved even when quota is available.
  store.saveHealth("a", {
    credentialGeneration: gen, checkedAt: clock,
    blockedUntil: clock + 30_000,
    quota: { fiveHour: { used: 10, resetsAt: clock + 60_000 } }
  });
  assert.equal(classifyAccountQuota(store.health("a"), clock).state, "cooldown");
  const cdRes = await wrapped.streamSimple(codexModel, normalizeContext({ messages: [] })).result();
  assert.equal(cdRes.stopReason, "error");
  assert.match(cdRes.errorMessage ?? "", /cooling down after a provider rate limit/);
  assert.equal(existsSync(authPath), true, "credentials never deleted during recovery");
});

// ============================================================================
// Issue #41: Continuity-only wrappers do not mark native providers as routed
// ============================================================================

test("#41: single effective routing predicate distinguishes continuity-wrapped native, managed, off, blocked, and model switch / remove-last cleanup", async t => {
  const f = makeEnvFixture(t, "issue41");
  const nativeAnthropicCalls: string[] = [];
  const anthropicProvider: Provider = {
    id: "anthropic", name: "Anthropic",
    auth: { apiKey: { name: "key", resolve: async () => ({ auth: { apiKey: "native-anthropic-key" } }) } },
    getModels: () => [anthropicModel],
    stream: (m, c, o) => anthropicProvider.streamSimple(m, c, o as SimpleStreamOptions),
    streamSimple: (m, _c, o) => {
      nativeAnthropicCalls.push(o?.apiKey ?? "none");
      const s = createAssistantMessageEventStream();
      s.push({
        type: "done", reason: "stop",
        message: {
          role: "assistant", provider: m.provider, api: m.api, model: m.id,
          content: [{ type: "text", text: "native-ok" }], stopReason: "stop", timestamp: 1,
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
        }
      });
      s.end();
      return s;
    }
  };
  let policy: AccountRoutingSettings = { mode: "sticky", accounts: [] };
  const registered = new Map<string, Provider>();
  const statuses = new Map<string, string | undefined>();
  let activeModel: Model<Api> = openaiModel;
  const ctx = {
    isIdle: () => true, hasUI: true, mode: "tui",
    get model() { return activeModel; },
    sessionManager: { getSessionId: () => "sess-41", getEntries: () => [] },
    modelRegistry: {
      getAll: () => [openaiModel, anthropicModel],
      getProvider: (id: string) => id === "openai" ? f.provider : id === "anthropic" ? anthropicProvider : undefined,
      refresh: async () => ({ errors: new Map(), aborted: false })
    },
    ui: {
      notify() {},
      setStatus: (key: string, value: string | undefined) => statuses.set(key, value)
    }
  };
  const accounts = new Accounts(
    { registerProvider: (p: Provider) => registered.set(p.id, p) } as never,
    () => policy,
    next => { policy = next; },
    f.directory
  );
  await accounts.ready(ctx as never);

  // Create continuity storage by dispatching one request on routed provider openai.
  const routedOpenAI = registered.get("openai")!;
  await routedOpenAI.streamSimple(openaiModel, normalizeContext({ messages: [] }), { sessionId: "sess-41" }).result();
  assert.equal(accounts.store.continuity.exists(), true);
  assert.equal(statuses.get("pi-jar.account"), "account:a");

  // Re-sync: anthropic now gets a continuity-only wrapper, yet routesProvider("anthropic") MUST remain false!
  accounts.sync(ctx as never);
  assert.ok(registered.has("anthropic"), "anthropic is continuity-wrapped");
  assert.equal(accounts.routesProvider("openai"), true);
  assert.equal(accounts.routesProvider("anthropic"), false);
  assert.deepEqual(accounts.providerRouting("anthropic"), { kind: "native", routed: false, continuityWrapped: true });
  assert.deepEqual(accounts.providerRouting("openai"), { kind: "managed", routed: true, continuityWrapped: true });

  // Dispatching on continuity-wrapped anthropic still uses native credentials cleanly.
  const wrappedAnthropic = registered.get("anthropic")!;
  const nativeRes = await wrappedAnthropic.streamSimple(anthropicModel, normalizeContext({ messages: [] }), { sessionId: "sess-41", apiKey: "native-anthropic-key" }).result();
  assert.equal(nativeRes.stopReason, "stop");
  assert.deepEqual(nativeAnthropicCalls, ["native-anthropic-key"]);

  // Switching active model to native/unmanaged provider clears pi-jar.account marker.
  activeModel = anthropicModel;
  accounts.syncModelStatus(ctx as never);
  assert.equal(statuses.get("pi-jar.account"), undefined);

  // Switching back to routed openai restores the actually dispatched account marker.
  activeModel = openaiModel;
  accounts.syncModelStatus(ctx as never);
  assert.equal(statuses.get("pi-jar.account"), "account:a");

  // Mode off keeps continuity wrappers but routesProvider is false for all providers.
  policy = { mode: "off", accounts: [] };
  accounts.sync(ctx as never);
  assert.equal(accounts.routesProvider("openai"), false);
  assert.equal(accounts.providerRouting("openai").kind, "off");
  assert.equal(statuses.get("pi-jar.account"), undefined);

  // Unsafe policy with accounts configured blocks fail-closed.
  policy = unsafeAccountRouting("corrupt");
  accounts.sync(ctx as never);
  assert.equal(accounts.routesProvider("openai"), true);
  assert.equal(accounts.routesProvider("anthropic"), true);
  assert.equal(accounts.providerRouting("anthropic").kind, "blocked");

  // Removing the last openai account flips openai to unmanaged/native and clears footer marker.
  policy = { mode: "sticky", accounts: [] };
  accounts.sync(ctx as never);
  await accounts.remove("a", ctx as never);
  await accounts.remove("b", ctx as never);
  assert.equal(accounts.routesProvider("openai"), false);
  assert.equal(accounts.providerRouting("openai").kind, "native");
  assert.equal(statuses.get("pi-jar.account"), undefined);
});

// ============================================================================
// Issue #42: Inherited worker routing policy is read-only & fails closed
// ============================================================================

test("#42: inherited worker routing policy rejects mutations without touching parent prefs and preserves fail-closed malformed lock", async t => {
  const f = makeEnvFixture(t, "issue42");
  const inherited: AccountRoutingSettings = { mode: "sticky", accounts: ["a"] };
  let parentPrefWrites = 0;
  const parentPrefs: AccountRoutingSettings = { mode: "sticky", accounts: [] };
  const notices: string[] = [];
  const ctx = {
    isIdle: () => true, hasUI: true, mode: "tui",
    modelRegistry: { getAll: () => [openaiModel], getProvider: () => f.provider, refresh: async () => ({ errors: new Map(), aborted: false }) },
    ui: { notify: (msg: string) => notices.push(msg), setStatus() {} }
  };

  // Worker with valid inherited read-only policy.
  const worker = new Accounts(
    { registerProvider() {} } as never,
    () => inherited,
    () => { parentPrefWrites++; },
    f.directory,
    undefined,
    { readOnly: true }
  );
  assert.equal(worker.isReadOnlyPolicy(), true);
  assert.throws(() => worker.pin("openai", "b", ctx as never), /read-only/);
  assert.throws(() => worker.pin("openai", "a", ctx as never), /read-only/);
  await assert.rejects(() => worker.command("pin openai b", ctx as never), /read-only/);
  await assert.rejects(() => worker.command("auto openai", ctx as never), /read-only/);
  await assert.rejects(() => worker.command("mode off", ctx as never), /read-only/);
  await assert.rejects(() => worker.command("use all", ctx as never), /read-only/);
  await assert.rejects(() => worker.routing("round-robin", ctx as never), /read-only/);
  assert.equal(parentPrefWrites, 0, "parent profile preferences were never mutated");
  assert.deepEqual(parentPrefs, { mode: "sticky", accounts: [] });

  // Fresh dispatch still honors inherited policy (only "a").
  const res = await worker.router.wrap(f.provider).streamSimple(openaiModel, normalizeContext({ messages: [] })).result();
  assert.equal(res.stopReason, "stop");
  assert.equal(f.dispatched.at(-1)?.key, "secret-key-a");

  // Defense-in-depth: even if constructed without explicit readOnly flag, fixed inherited getter cannot report false success.
  const naiveWorker = new Accounts(
    { registerProvider() {} } as never,
    () => inherited,
    () => { /* simulates updating ignored visualSettings */ },
    f.directory
  );
  assert.throws(() => naiveWorker.pin("openai", "a", ctx as never), /did not take effect/);

  // Malformed inherited policy stays fail-closed and cannot be turned off by the worker.
  const prevEnv = process.env[ACCOUNT_ROUTING_ENV];
  process.env[ACCOUNT_ROUTING_ENV] = "{not-json";
  t.after(() => {
    if (prevEnv === undefined) delete process.env[ACCOUNT_ROUTING_ENV];
    else process.env[ACCOUNT_ROUTING_ENV] = prevEnv;
  });
  const malformed = inheritedAccountRouting()!;
  assert.ok(malformed.invalid);
  const lockedWorker = new Accounts(
    { registerProvider() {} } as never,
    () => malformed,
    () => { parentPrefWrites++; },
    f.directory,
    undefined,
    { readOnly: true, readOnlyReason: "Inherited policy is malformed and locked read-only" }
  );
  await assert.rejects(() => lockedWorker.command("mode off", ctx as never), /locked read-only/);
  await assert.rejects(() => lockedWorker.command("mode sticky", ctx as never), /locked read-only/);
  assert.equal(parentPrefWrites, 0);
  const blockedRes = await lockedWorker.router.wrap(f.provider).streamSimple(openaiModel, normalizeContext({ messages: [] })).result();
  assert.equal(blockedRes.stopReason, "error");
  assert.match(blockedRes.errorMessage ?? "", /unsafe/);

  // Settings UI shows INHERITED label and refuses changes without calling update.
  let settingsUpdates = 0;
  let renderedAccountsTab = "";
  const settingsNotices: string[] = [];
  const settingsCtx = {
    hasUI: true, mode: "tui",
    ui: {
      notify: (m: string) => settingsNotices.push(m),
      custom: async (factory: Function) => {
        const pane = factory(mockTui, mockTheme, {}, () => {});
        pane.handleInput("\t"); pane.handleInput("\t"); pane.handleInput("\t"); // Accounts tab
        renderedAccountsTab = pane.render(80).join("\n");
        pane.handleInput("\r"); // attempt to cycle mode
        pane.handleInput("\x1b");
      }
    }
  };
  await openJarSettings(
    settingsCtx as never,
    () => defaultVisualSettings(),
    () => { settingsUpdates++; },
    [],
    undefined,
    undefined,
    undefined,
    { effective: () => inherited, readOnlyReason: () => worker.readOnlyPolicyReason() }
  );
  assert.match(renderedAccountsTab, /STICKY \(INHERITED\)/);
  assert.equal(settingsUpdates, 0);
  assert.ok(settingsNotices.some(m => m.includes("read-only")));
});
