import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, chmodSync, lstatSync, readFileSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream, createModels, InMemoryCredentialStore, normalizeContext, type Provider, type Model, type Api, type AssistantMessage, type SimpleStreamOptions, type ImageModel, type ImageApi, type ClassifierModel, type ClassifierApi } from "@earendil-works/pi-ai";
import { AccountStore, mergeHealth } from "../src/account-store.ts";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { ModelRuntime, ModelRegistry } from "@earendil-works/pi-coding-agent";
import { AccountRouter, remainingQuota, retryAfter } from "../src/account-router.ts";
import { parseAccountRouting, isUnsafeRouting, unsafeAccountRouting, type AccountRoutingSettings } from "../src/account-settings.ts";
import { defaultVisualSettings, loadVisualSettings, saveVisualSettings, SETTINGS_FILE } from "../src/settings.ts";
import { ProfileStore, ProfileLoadError, settingsAfterProfileFailure, PROFILE_FILE } from "../src/profiles.ts";
import { Accounts, inheritedAccountRouting } from "../src/accounts.ts";
import { ACCOUNT_ROUTING_ENV } from "../src/account-settings.ts";
import { askRole, SideUsage } from "../src/side-model.ts";

const model: Model<Api> = { id: "test-model", name: "Test", api: "openai-completions", provider: "openai",
  baseUrl: "https://example.invalid", reasoning: false, input: ["text"], contextWindow: 10000, maxTokens: 100,
  cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } };
const context = normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: 1 }] });
function message(key: string): AssistantMessage {
  return { role: "assistant", content: [{ type: "text", text: key }], api: model.api, model: model.id, provider: model.provider,
    timestamp: 1, stopReason: "stop", usage: { input: 2, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 3,
      cost: { input: 0.1, output: 0.1, cacheRead: 0, cacheWrite: 0, total: 0.2 } } };
}
function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "jar-accounts-"));
  t.after(() => { rmSync(directory, { recursive: true, force: true }); delete process.env.JAR_TEST_A; delete process.env.JAR_TEST_B; });
  const store = new AccountStore(directory);
  for (const [name, env, key] of [["a", "JAR_TEST_A", "key-a"], ["b", "JAR_TEST_B", "key-b"]]) {
    process.env[env!] = key;
    store.reserve(name!); store.save({ version: 1, name: name!, provider: "openai", auth: "env", env });
  }
  let settings: AccountRoutingSettings = { mode: "sticky", accounts: [] };
  const calls: string[] = [];
  const requests: SimpleStreamOptions[] = [];
  let responseStatus = 200;
  let partial = false;
  const provider: Provider = {
    id: "openai", name: "Test", auth: { apiKey: { name: "Default", resolve: async () => ({ auth: { apiKey: "primary" } }) } },
    getModels: () => [model],
    stream: (m, c, o) => provider.streamSimple(m, c, o as SimpleStreamOptions),
    streamSimple: (_model, _context, options) => {
      const stream = createAssistantMessageEventStream();
      void (async () => {
        const key = options?.apiKey ?? "missing";
        calls.push(key);
        requests.push(options ?? {});
        await options?.onPayload?.({ test: true }, _model);
        const status = responseStatus;
        responseStatus = 200;
        await options?.onResponse?.({ status, headers: { "retry-after": "120" } }, _model);
        const result = { ...message(key), provider: _model.provider, model: _model.id };
        if (status !== 200 && !partial) result.content = [];
        stream.push({ type: "start", partial: result });
        if (partial) stream.push({ type: "text_delta", contentIndex: 0, delta: "partial", partial: result });
        if (status !== 200) {
          result.stopReason = "error"; result.errorMessage = "limited";
          result.usage = message("").usage; result.usage.totalTokens = 0; result.usage.cost.total = 0;
          stream.push({ type: "error", reason: "error", error: result });
        } else stream.push({ type: "done", reason: "stop", message: result });
        stream.end();
      })();
      return stream;
    }
  };
  const router = new AccountRouter(store, () => settings);
  return { directory, store, calls, requests, provider, router, setMode(mode: AccountRoutingSettings["mode"]) { settings = { ...settings, mode }; },
    allow(accounts: string[]) { settings = { ...settings, accounts }; },
    fail(status: number, expose = false) { responseStatus = status; partial = expose; } };
}

test("canonical provider/model IDs, hooks and usage survive account routing", async t => {
  const f = fixture(t);
  const runtime = createModels(); runtime.setProvider(f.router.wrap(f.provider));
  let payloads = 0; let responses = 0;
  const result = await runtime.streamSimple(model, context, { onPayload: () => { payloads++; }, onResponse: () => { responses++; } }).result();
  assert.equal(result.content[0]?.type, "text");
  assert.equal((result.content[0] as { text: string }).text, "key-a");
  assert.deepEqual([result.provider, result.model, result.usage.totalTokens, result.usage.cost.total, payloads, responses], ["openai", "test-model", 3, 0.2, 1, 1]);
  assert.equal(lstatSync(join(f.store.root, "a")).mode & 0o777, 0o700);
  assert.equal(lstatSync(join(f.store.root, "a", "account.json")).mode & 0o777, 0o600);
  assert.doesNotMatch(readFileSync(join(f.store.root, "a", "account.json"), "utf8"), /key-a/);
});

test("routing policies preserve sticky affinity, rotate, and respect profile allowlists", async t => {
  const f = fixture(t); const provider = f.router.wrap(f.provider);
  const ask = () => provider.streamSimple(model, context).result();
  await ask(); await ask();
  f.setMode("round-robin"); await ask(); await ask();
  f.allow(["b"]); await ask();
  assert.deepEqual(f.calls, ["key-a", "key-a", "key-a", "key-b", "key-b"]);
  assert.equal(f.router.status().find(item => item.name === "b")?.lastUsed, true, "menu identifies the account actually routed");
  assert.equal(f.router.status().find(item => item.name === "a")?.lastUsed, false);
  f.allow(["not-configured"]);
  assert.match((await ask()).errorMessage!, /No eligible openai account/);
  assert.equal(f.calls.length, 5);
  f.setMode("off");
  assert.equal(f.router.status().some(account => account.lastUsed), false, "disabled routing never claims an active pool account");
  await ask(); assert.equal(f.calls.at(-1), "missing"); // direct provider call, no runtime auth
});

test("per-provider account pin preserves independent provider pools and automatic retry", async t => {
  const f = fixture(t);
  const otherModel: Model<Api> = { ...model, provider: "other", id: "other-model" };
  process.env.JAR_OTHER_ACCOUNT = "other-key";
  t.after(() => { delete process.env.JAR_OTHER_ACCOUNT; });
  f.store.reserve("third");
  f.store.save({ version: 1, name: "third", provider: "other", auth: "env", env: "JAR_OTHER_ACCOUNT" });
  const otherCalls: string[] = [];
  const otherProvider: Provider = {
    ...f.provider, id: "other", getModels: () => [otherModel],
    streamSimple: (_model, _context, options) => {
      otherCalls.push(options?.apiKey ?? "missing");
      const output = createAssistantMessageEventStream();
      output.push({ type: "done", reason: "stop", message: { ...message(options?.apiKey ?? "missing"), provider: "other", model: "other-model" } });
      output.end();
      return output;
    }
  };
  let config: AccountRoutingSettings = { mode: "sticky", accounts: [], pinned: { openai: "b" } };
  const router = new AccountRouter(f.store, () => config);
  assert.equal((await router.wrap(f.provider).streamSimple(model, context).result()).stopReason, "stop");
  assert.equal(f.calls.at(-1), "key-b", "pin applies to matching provider only");
  assert.equal((await router.wrap(otherProvider).streamSimple(otherModel, context).result()).stopReason, "stop");
  assert.deepEqual(otherCalls, ["other-key"], "another provider retains its own credentials");
  f.fail(429);
  const pinnedResult = await router.wrap(f.provider).streamSimple(model, context).result();
  assert.equal(pinnedResult.stopReason, "error", "explicit pin does not route to another account");
  assert.deepEqual(f.calls, ["key-b", "key-b"]);
  config = { mode: "sticky", accounts: [] };
  const resumed = await router.wrap(f.provider).streamSimple(model, context).result();
  assert.equal(resumed.stopReason, "stop");
  assert.equal(f.calls.at(-1), "key-a", "automatic routing can fall back after pinned account cooldown");
});

test("pin commands validate provider ownership, persist profile policy, and clean up on exclusion", async t => {
  const f = fixture(t);
  let config: AccountRoutingSettings = { mode: "sticky", accounts: [] };
  const notices: string[] = [];
  const accounts = new Accounts({} as never, () => config, next => { config = next; }, f.directory);
  const ctx = { ui: { notify: (message: string) => notices.push(message) } };
  accounts.pin("openai", "b", ctx as never);
  assert.deepEqual(config.pinned, { openai: "b" });
  assert.deepEqual(parseAccountRouting(JSON.parse(accounts.environment()[ACCOUNT_ROUTING_ENV]!)), config);
  await accounts.command("use a", ctx as never);
  assert.equal(config.pinned, undefined, "excluding a pin clears it rather than stranding it");
  assert.throws(() => accounts.pin("openai", "b", ctx as never), /excluded/);
  await accounts.command("use all", ctx as never);
  assert.throws(() => accounts.pin("not-openai", "b", ctx as never), /not configured for provider/);
  accounts.pin("openai", "a", ctx as never);
  accounts.pin("openai", undefined, ctx as never);
  assert.equal(config.pinned, undefined);
  assert.ok(notices.some(text => text.includes("Automatic account selection restored")));
  assert.equal(parseAccountRouting({ mode: "sticky", accounts: [], pinned: { openai: "../bad" } }).invalid !== undefined, true,
    "invalid pinned identities lock routing instead of turning it off");
});

test("429 does not cross an unknown account boundary, with shared cooldown", async t => {
  const f = fixture(t); f.fail(429);
  const runtime = createModels(); runtime.setProvider(f.router.wrap(f.provider));
  const result = await runtime.streamSimple(model, context).result();
  assert.equal(result.stopReason, "error"); assert.deepEqual(f.calls, ["key-a"]);
  assert.ok(f.store.health("a").blockedUntil! > Date.now());
  const other = new AccountRouter(f.store, () => ({ mode: "sticky", accounts: [] }));
  await other.wrap(f.provider).streamSimple(model, context).result();
  assert.equal(f.calls.at(-1), "key-b");
});

for (const [status, partial] of [[429, true], [500, false], [401, false]] as const) {
  test(`does not replay exposed output or unrelated failures (${status}, partial=${partial})`, async t => {
    const f = fixture(t); f.fail(status, partial);
    const result = await f.router.wrap(f.provider).streamSimple(model, context).result();
    assert.equal(result.stopReason, "error"); assert.deepEqual(f.calls, ["key-a"]);
  });
}

test("exhausted windows are excluded, reset windows expire, quota-first picks most remaining", async t => {
  const f = fixture(t); f.setMode("quota-first");
  f.store.saveHealth("a", { quota: { fiveHour: { used: 95 }, week: { used: 20 } } });
  f.store.saveHealth("b", { quota: { fiveHour: { used: 20 }, week: { used: 30 } } });
  const provider = f.router.wrap(f.provider);
  await provider.streamSimple(model, context).result(); assert.equal(f.calls.at(-1), "key-b");
  f.store.saveHealth("b", { quota: { week: { used: 100 } } });
  await provider.streamSimple(model, context).result(); assert.equal(f.calls.at(-1), "key-a");
  f.store.saveHealth("a", { quota: { fiveHour: { used: 100, resetsAt: Date.now() - 1 } } });
  await provider.streamSimple(model, context).result(); assert.equal(f.calls.at(-1), "key-a");
});

test("abort does not invoke any account or fail over", async t => {
  const f = fixture(t); const abort = new AbortController(); abort.abort();
  const result = await f.router.wrap(f.provider).streamSimple(model, context, { signal: abort.signal }).result();
  assert.equal(result.stopReason, "aborted"); assert.deepEqual(f.calls, []);
});

test("broken account credentials do not prevent routing to healthy accounts", async t => {
  const f = fixture(t); delete process.env.JAR_TEST_A;
  const result = await f.router.wrap(f.provider).streamSimple(model, context).result();
  assert.equal(result.stopReason, "stop"); assert.deepEqual(f.calls, ["key-b"]);
});

test("account storage rejects traversal, symlinks and public permissions", t => {
  const f = fixture(t);
  assert.throws(() => f.store.reserve("../escape"));
  assert.throws(() => f.store.reserve("a"));
  symlinkSync(join(f.store.root, "a"), join(f.store.root, "linked"));
  assert.throws(() => f.store.list(), /not links/);
  rmSync(join(f.store.root, "linked"));
  if (process.platform !== "win32") {
    chmodSync(join(f.store.root, "a", "account.json"), 0o644);
    assert.throws(() => f.store.list(), /private/);
  }
});

test("routing settings migrate safely and persist with profiles without secrets", t => {
  const f = fixture(t);
  const settings = { ...defaultVisualSettings(), accountRouting: { mode: "quota-first" as const, accounts: ["b"], pinned: { openai: "b" } } };
  saveVisualSettings(f.directory, settings);
  assert.deepEqual(loadVisualSettings(f.directory).accountRouting, settings.accountRouting);
  const profiles = new ProfileStore(f.directory);
  const profile = profiles.add("Accounts", "pi-jar-dark", settings, { version: 2, roles: { worker: "openai/test-model" } });
  const reloaded = new ProfileStore(f.directory).list().find(item => item.id === profile.id)!;
  assert.deepEqual(reloaded.settings.accountRouting, settings.accountRouting);
  assert.equal(reloaded.roles.roles.worker, "openai/test-model");
  assert.equal(parseAccountRouting({ mode: "unknown", accounts: [] }).invalid !== undefined, true);
  assert.equal(parseAccountRouting({ mode: "sticky", accounts: ["../escape"] }).invalid !== undefined, true);
  assert.deepEqual(parseAccountRouting(undefined), { mode: "off", accounts: [] }, "only an absent policy means off");
});

for (const [header, expected] of [["120", 121000], ["Thu, 01 Jan 1970 00:02:00 GMT", 120000], ["invalid", 61000]] as const) {
  test(`Retry-After supports ${header}`, () => {
    assert.equal(retryAfter({ status: 429, headers: { "Retry-After": header } }, 1000), expected);
  });
}
test("request instrumentation and non-auth options survive; primary request secrets do not", async t => {
  const f = fixture(t);
  const hook = async () => {};
  await f.router.wrap(f.provider).streamSimple(model, context, {
    apiKey: "unrelated-primary", env: { KEY: "unrelated-primary" }, headers: { Authorization: "Bearer primary", "OpenAI-Organization": "primary-org", "ChatGPT-Account-ID": "primary-account", "X-Trace-Id": "trace" },
    reasoning: "high", temperature: 0.3, onProviderStreamEvent: hook
  }).result();
  const options = f.requests[0]!;
  assert.equal(options.apiKey, "key-a");
  assert.equal(options.headers?.Authorization, undefined);
  assert.equal(options.headers?.["OpenAI-Organization"], undefined, "avoid forwarding stale provider organization identity");
  assert.equal(options.headers?.["ChatGPT-Account-ID"], undefined, "avoid forwarding another account's ID");
  assert.equal(options.headers?.["X-Trace-Id"], "trace");
  assert.equal(options.env?.KEY, undefined);
  assert.deepEqual([options.reasoning, options.temperature, options.onProviderStreamEvent, options.maxRetries], ["high", 0.3, hook, 0]);
});

test("native request-setup failures terminate with an error without replaying", async t => {
  const f = fixture(t);
  let attempts = 0;
  const provider = { ...f.provider, streamSimple: () => { attempts++; throw new Error("setup failed"); } };
  const result = await f.router.wrap(provider).streamSimple(model, context).result();
  assert.equal(result.stopReason, "error");
  assert.equal(attempts, 1);
});

test("side-call roles route without model aliases and keep actual usage", async t => {
  const f = fixture(t); f.setMode("round-robin");
  const runtime = createModels(); runtime.setProvider(f.router.wrap(f.provider));
  const ctx = { model, modelRegistry: { find: () => model, streamSimple: runtime.streamSimple.bind(runtime) } };
  const roles = { resolve: () => ({ provider: model.provider, model: model.id }) };
  const usage = new SideUsage();
  await askRole(ctx as never, roles as never, usage, "advisor", "system", "prompt");
  await askRole(ctx as never, roles as never, usage, "worker", "system", "prompt");
  assert.deepEqual(f.calls, ["key-a", "key-b"]);
  assert.deepEqual(usage.all().map(call => [call.role, call.model, call.input, call.output, call.cost]),
    [["advisor", "openai/test-model", 2, 1, 0.2], ["worker", "openai/test-model", 2, 1, 0.2]]);
});

test("image and classifier calls share account selection while preserving native usage", async t => {
  const f = fixture(t); f.setMode("round-robin");
  const image: ImageModel<ImageApi> = { ...model, type: "image", output: ["image"] };
  const classifier: ClassifierModel<ClassifierApi> = { ...model, compat: undefined, type: "classifier" };
  const calls: string[] = [];
  const provider: Provider = { ...f.provider,
    getAllModels: () => [model, image, classifier],
    generateImages: async (selected, _context, options) => {
      calls.push(options?.apiKey ?? "missing");
      return { api: selected.api, provider: selected.provider, model: selected.id, output: [], stopReason: "stop", timestamp: 1, usage: message("").usage };
    },
    classify: async (selected, _context, options) => {
      calls.push(options?.apiKey ?? "missing");
      return { api: selected.api, provider: selected.provider, model: selected.id, answers: {}, stopReason: "stop", timestamp: 1, usage: message("").usage };
    }
  };
  const runtime = createModels(); runtime.setProvider(f.router.wrap(provider));
  const images = await runtime.generateImages(image, { prompt: "hello" } as never);
  const answers = await runtime.classify(classifier, { state: {}, questions: {} });
  assert.deepEqual(calls, ["key-a", "key-b"]);
  assert.deepEqual([images.stopReason, answers.stopReason, images.usage?.totalTokens, answers.usage?.totalTokens], ["stop", "stop", 3, 3]);
});

test("deferred requests fail explicitly without selecting an account", async t => {
  const f = fixture(t);
  const result = await f.router.wrap(f.provider).streamSimple(model, context, { deferred: true }).result();
  assert.match(result.errorMessage!, /Deferred requests require account routing off/);
  assert.deepEqual(f.calls, []);
});

test("routing on/off installs and restores native providers, and on preserves an active policy", async t => {
  const f = fixture(t);
  let settings: AccountRoutingSettings = { mode: "off", accounts: [] };
  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
  runtime.registerNativeProvider(f.provider);
  const notices: string[] = [];
  const ctx = { hasUI: false, isIdle: () => true, modelRegistry: new ModelRegistry(runtime), ui: { notify: (text: string) => notices.push(text) } };
  const accounts = new Accounts({ registerProvider: (provider: Provider) => runtime.registerNativeProvider(provider) } as never,
    () => settings, next => { settings = next; }, f.directory);
  await accounts.routing("on", ctx as never);
  assert.equal(settings.mode, "sticky");
  await runtime.streamSimple(model, context).result();
  assert.equal(f.calls.at(-1), "key-a");
  await accounts.routing("quota-first", ctx as never);
  await accounts.routing("on", ctx as never);
  assert.equal(settings.mode, "quota-first");
  await accounts.routing("off", ctx as never);
  assert.equal(settings.mode, "off");
  await runtime.streamSimple(model, context).result();
  assert.equal(f.calls.at(-1), "primary");
  await accounts.routing("status", ctx as never);
  assert.ok(notices.some(text => text.includes("Account routing: off")));
  await assert.rejects(accounts.routing("invalid", ctx as never), /Usage: \/jar routing/);
});

test("subagents inherit routing policy/allowlist without credentials", t => {
  const f = fixture(t);
  const settings: AccountRoutingSettings = { mode: "quota-first", accounts: ["b"] };
  const accounts = new Accounts({} as never, () => settings, () => {}, f.directory);
  const env = accounts.environment();
  assert.deepEqual(Object.keys(env), [ACCOUNT_ROUTING_ENV]);
  assert.doesNotMatch(JSON.stringify(env), /key-a|key-b|refresh|access/);
  const previous = process.env[ACCOUNT_ROUTING_ENV];
  process.env[ACCOUNT_ROUTING_ENV] = env[ACCOUNT_ROUTING_ENV];
  try { assert.deepEqual(inheritedAccountRouting(), settings); }
  finally {
    if (previous === undefined) delete process.env[ACCOUNT_ROUTING_ENV];
    else process.env[ACCOUNT_ROUTING_ENV] = previous;
  }
});

test("quota score uses the most constrained unexpired window", () => {
  assert.equal(remainingQuota({ fiveHour: { used: 50 }, week: { used: 90 } }, 1), 10);
  assert.equal(remainingQuota({ week: { used: 100, resetsAt: 1 } }, 2), undefined);
});

test("a stale quota refresh never clears a cooldown another writer recorded", () => {
  const cooled = { blockedUntil: 5000, quota: { week: { used: 10 } }, checkedAt: 100 };
  assert.deepEqual(mergeHealth(cooled, { quota: { week: { used: 20 } }, checkedAt: 200 }),
    { blockedUntil: 5000, quota: { week: { used: 20 } }, checkedAt: 200 });
  assert.deepEqual(mergeHealth(cooled, { ...cooled, blockedUntil: 9000 }).blockedUntil, 9000);
  assert.deepEqual(mergeHealth({ ...cooled, checkedAt: 300 }, { quota: { week: { used: 99 } }, checkedAt: 200 }).quota, { week: { used: 10 } },
    "an older quota snapshot does not replace a newer one");
});

test("health updates from separate processes are serialized: no lost cooldowns or increments", async t => {
  const f = fixture(t);
  const store = fileURLToPath(new URL("../src/account-store.ts", import.meta.url));
  const worker = (role: "quota" | "cooldown") => `
    import { AccountStore } from ${JSON.stringify(store)};
    const store = new AccountStore(${JSON.stringify(f.directory)});
    for (let index = 0; index < 60; index++) {
      store.updateHealth("a", (current) => {
        const quota = { week: { used: ((current.quota?.week?.used ?? 0) + 1) } };
        if (${JSON.stringify(role)} === "cooldown" && index === 30) return { ...current, quota, blockedUntil: 4102444800000 };
        return { ...current, quota, checkedAt: (current.checkedAt ?? 0) + 1 };
      });
    }`;
  const run = (role: "quota" | "cooldown") => promisify(execFile)(process.execPath,
    ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", worker(role)]);
  await Promise.all([run("quota"), run("cooldown"), run("quota")]);
  const health = f.store.health("a");
  assert.equal(health.quota?.week?.used, 180, "every read/modify/write saw the previous one");
  assert.equal(health.blockedUntil, 4102444800000, "a concurrent quota refresh did not erase the 429 cooldown");
  assert.equal(lstatSync(join(f.store.root, "a", "health.json")).mode & 0o777, 0o600);
  assert.throws(() => lstatSync(join(f.store.root, "a", "health.lock")), /ENOENT/, "the lock is released");
});

test("a routing policy change during a request does not authorize cross-account retry", async t => {
  const f = fixture(t); f.fail(429);
  const provider = f.router.wrap(f.provider);
  const pending = provider.streamSimple(model, context).result();
  f.allow(["a"]);
  f.setMode("off");
  const result = await pending;
  assert.equal(result.stopReason, "error", "the policy cannot authorize cross-account retry");
  assert.deepEqual(f.calls, ["key-a"]);
  await provider.streamSimple(model, context).result();
  assert.equal(f.calls.at(-1), "missing", "the next request uses the new policy");
});

test("private account removal is explicit, scoped and fails closed on unknown files", t => {
  const fixture = mkdtempSync(join(tmpdir(), "pi-jar-remove-"));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const store = new AccountStore(fixture);
  store.reserve("work");
  store.save({ version: 1, name: "work", provider: "openai", auth: "env", env: "WORK_KEY" });
  store.saveHealth("work", { blockedUntil: Date.now() + 1000 });
  const path = join(store.root, "work");
  writeFileSync(join(path, "unexpected.txt"), "do not delete");
  assert.throws(() => store.remove("work"), /unexpected files or active locks/);
  assert.ok(existsSync(join(path, "account.json")));
  rmSync(join(path, "unexpected.txt"));
  store.remove("work");
  assert.equal(existsSync(path), false);
  assert.deepEqual(store.list(), []);
  assert.throws(() => store.remove("work"), /Unknown account/);
});

test("sign-out preserves OAuth account label and leaves Pi primary credentials untouched", async t => {
  const directory = mkdtempSync(join(tmpdir(), "pi-jar-logout-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = new AccountStore(directory);
  store.reserve("work");
  store.save({ version: 1, name: "work", provider: "openai-codex", auth: "oauth" });
  const authPath = join(store.root, "work", "auth.json");
  writeFileSync(authPath, JSON.stringify({ "openai-codex": { type: "oauth", access: "a", refresh: "r", expires: 1 } }), { mode: 0o600 });
  const primary = join(directory, "auth.json");
  writeFileSync(primary, "primary login", { mode: 0o600 });
  const definition = store.list()[0]!;
  assert.equal(store.hasCredentials(definition), true);
  let policy: AccountRoutingSettings = { mode: "sticky", accounts: [], pinned: { "openai-codex": "work" } };
  const accounts = new Accounts({ registerProvider() {} } as never, () => policy, next => { policy = next; }, directory);
  await accounts.logout("work", { isIdle: () => true, hasUI: false, ui: { notify() {} },
    modelRegistry: { getProvider: () => undefined, refresh: async () => {} } } as never);
  assert.equal(store.hasCredentials(definition), false);
  assert.equal(store.list().length, 1);
  assert.equal(policy.pinned, undefined);
  assert.equal(readFileSync(primary, "utf8"), "primary login");
  assert.deepEqual(JSON.parse(readFileSync(authPath, "utf8")), {}, "only this provider's entry was removed, through Pi's credential store");
});

test("native provider login identity follows Pi settings and stays stable otherwise", t => {
  const fixture = mkdtempSync(join(tmpdir(), "pi-jar-device-"));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const store = new AccountStore(fixture);
  const created = store.deviceId();
  assert.match(created, /^[0-9a-f-]{36}$/i);
  assert.equal(store.deviceId(), created);
  assert.deepEqual(store.list(), [], "identity marker must never look like an account directory");
  const piDeviceId = "12345678-1234-4234-8234-123456789abc";
  writeFileSync(join(fixture, "settings.json"), JSON.stringify({ deviceId: piDeviceId }));
  assert.equal(store.deviceId(), piDeviceId, "reuse Pi's native installation ID when present");
});

test("pinning from disabled routing activates same-provider sticky routing and preserves model selection", async t => {
  const f = fixture(t);
  let policy: AccountRoutingSettings = { mode: "off", accounts: [] };
  const wrapper = new AccountRouter(f.store, () => policy);
  const accounts = new Accounts({} as never, () => policy, next => { policy = next; }, f.directory);
  const ctx = { ui: { notify() {} } };
  accounts.pin("openai", "b", ctx as never);
  assert.equal(policy.mode, "sticky", "a switch is actionable even when routing was off");
  assert.deepEqual(policy.pinned, { openai: "b" });
  const reply = await wrapper.wrap(f.provider).streamSimple(model, context).result();
  assert.equal(reply.stopReason, "stop");
  assert.equal(f.calls.at(-1), "key-b");
  assert.equal(reply.provider, model.provider);
  assert.equal(reply.model, model.id);
  accounts.pin("openai", undefined, ctx as never);
  assert.equal(policy.mode, "sticky");
  assert.equal(policy.pinned, undefined);
});

test("separate providers maintain independent same-provider routing and never borrow credentials", async t => {
  const f = fixture(t);
  const secondary: Model<Api> = { ...model, provider: "second", id: "second-model" };
  process.env.JAR_SECONDARY_KEY = "second-secret";
  t.after(() => { delete process.env.JAR_SECONDARY_KEY; });
  f.store.reserve("second-work");
  f.store.save({ version: 1, name: "second-work", provider: "second", auth: "env", env: "JAR_SECONDARY_KEY" });
  const secondKeys: string[] = [];
  const secondProvider: Provider = {
    ...f.provider, id: "second", getModels: () => [secondary],
    streamSimple: (m, c, options) => {
      secondKeys.push(options?.apiKey ?? "missing");
      const result = { ...message(options?.apiKey ?? "missing"), provider: secondary.provider, model: secondary.id };
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "done", reason: "stop", message: result });
      stream.end();
      return stream;
    }
  };
  const settings: AccountRoutingSettings = { mode: "round-robin", accounts: [] };
  const router = new AccountRouter(f.store, () => settings);
  const first = router.wrap(f.provider), second = router.wrap(secondProvider);
  await first.streamSimple(model, context).result();
  await second.streamSimple(secondary, context).result();
  await first.streamSimple(model, context).result();
  await second.streamSimple(secondary, context).result();
  assert.deepEqual(f.calls, ["key-a", "key-b"], "rotation uses only the first provider's pool");
  assert.deepEqual(secondKeys, ["second-secret", "second-secret"], "second provider never borrows first-provider credentials");
  // Providers may expose identical model IDs. Routing must compare provider
  // identity first, not merely the model ID, or cross-provider auth can leak.
  const collidingModel: Model<Api> = { ...model, id: "second-model", provider: "openai" };
  const collision = await second.streamSimple(collidingModel, context).result();
  assert.equal(collision.stopReason, "error");
  assert.match(collision.errorMessage ?? "", /does not belong to routed provider second/);
  assert.deepEqual(secondKeys, ["second-secret", "second-secret"], "no secondary credentials used for a foreign-provider model");
});

test("cached account runtimes never reuse credentials after sign-out or missing environment", async t => {
  const f = fixture(t);
  const routed = f.router.wrap(f.provider);
  const first = await routed.streamSimple(model, context).result();
  assert.equal(first.stopReason, "stop");
  assert.deepEqual(f.calls, ["key-a"]);

  // Simulate credentials being removed while this Pi process keeps its cached runtime.
  delete process.env.JAR_TEST_A;
  const second = await routed.streamSimple(model, context).result();
  assert.equal(second.stopReason, "stop");
  assert.deepEqual(f.calls, ["key-a", "key-b"], "sticky selection skips credentials that no longer exist");

  delete process.env.JAR_TEST_B;
  const unavailable = await routed.streamSimple(model, context).result();
  assert.equal(unavailable.stopReason, "error");
  assert.match(unavailable.errorMessage ?? "", /No eligible openai account/);
  assert.deepEqual(f.calls, ["key-a", "key-b"], "no stale runtime or primary login fallback");

  const pinned = new AccountRouter(f.store, () => ({ mode: "sticky", accounts: [], pinned: { openai: "a" } }));
  const pinnedFailure = await pinned.wrap(f.provider).streamSimple(model, context).result();
  assert.equal(pinnedFailure.stopReason, "error", "a missing pinned account never borrows another identity");
  assert.deepEqual(f.calls, ["key-a", "key-b"]);
});

test("removing the sole allowed identity fails closed instead of broadening the provider pool", async t => {
  const f = fixture(t);
  let policy: AccountRoutingSettings = { mode: "sticky", accounts: ["a"], pinned: { openai: "a" } };
  const accounts = new Accounts({} as never, () => policy, next => { policy = next; }, f.directory);
  await assert.rejects(() => accounts.remove("a", { isIdle: () => true } as never), /last allowed account would enable other accounts/);
  assert.deepEqual(f.store.list().map(account => account.name), ["a", "b"]);
  assert.deepEqual(policy.accounts, ["a"]);
});

test("same-named model with a different provider API is never routed through another account", async t => {
  const f = fixture(t);
  const request: Model<Api> = { ...model, api: "anthropic-messages" };
  const response = await f.router.wrap(f.provider).streamSimple(request, context).result();
  assert.equal(response.stopReason, "error");
  assert.match(response.errorMessage ?? "", /No eligible openai account/);
  assert.deepEqual(f.calls, [], "no account key or model API mismatch reaches the provider");
});

test("provider-specific cooldown never blocks healthy accounts belonging to another provider", async t => {
  const f = fixture(t);
  f.store.saveHealth("a", { blockedUntil: Date.now() + 60_000 });
  const response = await f.router.wrap(f.provider).streamSimple(model, context).result();
  assert.equal(response.stopReason, "stop");
  assert.deepEqual(f.calls, ["key-b"]);
  assert.equal(f.router.status().find(account => account.name === "b")?.lastUsed, true);
});


test("removing the only configured allowlisted identity is rejected even before a later account is added", { timeout: 10000 }, async t => {
  const f = fixture(t);
  f.store.remove("b"); // The account directory now contains only the explicitly allowed identity.
  let policy: AccountRoutingSettings = { mode: "sticky", accounts: ["a"] };
  const accounts = new Accounts({} as never, () => policy, next => { policy = next; }, f.directory);
  await assert.rejects(() => accounts.remove("a", { isIdle: () => true } as never), /last allowed account/);
  assert.deepEqual(policy.accounts, ["a"]);
  assert.deepEqual(f.store.list().map(account => account.name), ["a"]);
  f.store.reserve("later");
  f.store.save({ version: 1, name: "later", provider: "openai", auth: "env", env: "JAR_TEST_B" });
  const routed = new AccountRouter(f.store, () => policy).wrap(f.provider);
  const result = await routed.streamSimple(model, context).result();
  assert.equal(result.stopReason, "stop");
  assert.deepEqual(f.calls, ["key-a"], "adding a new account cannot inherit access after rejected removal");
});

test("CLI remove works for orphaned providers and refuses invalid or unknown names", { timeout: 10000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "pi-jar-orphan-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  let policy: AccountRoutingSettings = { mode: "off", accounts: [] };
  const accounts = new Accounts({} as never, () => policy, next => { policy = next; }, directory);
  accounts.store.reserve("orphan");
  accounts.store.save({ version: 1, name: "orphan", provider: "deleted-plugin", auth: "oauth" });
  const ctx = { isIdle: () => true, ui: { notify() {} },
    modelRegistry: { getAll: () => [], getProvider: () => undefined } };
  await accounts.command("remove orphan", ctx as never);
  assert.deepEqual(accounts.store.list(), []);
  await assert.rejects(() => accounts.command("remove orphan", ctx as never), /Unknown account/);
  await assert.rejects(() => accounts.command("remove ..\/private", ctx as never), /Unknown account|names must/);
});

test("routing does not await delayed quota endpoints and validates only the preferred catalog", { timeout: 10000 }, async () => {
  const providerId = "openai-codex";
  const routedModel: Model<Api> = { ...model, provider: providerId };
  const definitions = Array.from({ length: 12 }, (_, index) => ({
    version: 1 as const, name: `pool-${index}`, provider: providerId, auth: "oauth" as const
  }));
  let active = 0, maximum = 0, checked = 0, probes = 0;
  const outstanding: Array<() => void> = [];
  const health = new Map<string, object>();
  const fakeStore = {
    list: () => definitions,
    hasCredentials: () => true,
    health: (name: string) => health.get(name) ?? {},
    updateHealth: (name: string, change: (health: object) => object) => {
      const updated = change(health.get(name) ?? {});
      health.set(name, updated);
      return updated;
    },
    ensureCredentialGeneration: () => {},
    models: () => Promise.resolve({
      getAuth: async () => ({ auth: { apiKey: "unused" }, source: "oauth" }),
      getAllAvailable: async () => {
        active++;
        maximum = Math.max(maximum, active);
        try { await new Promise(resolve => setTimeout(resolve, 30)); checked++; return [routedModel]; }
        finally { active--; }
      },
      streamSimple: () => {
        const stream = createAssistantMessageEventStream();
        stream.push({ type: "done", reason: "stop",
          message: { ...message("routed"), provider: providerId, model: routedModel.id } });
        stream.end();
        return stream;
      }
    }),
    continuityOptions: (_provider: string, options: SimpleStreamOptions | undefined) => options,
    continuity: { binding: () => undefined, hasRoutedHistory: () => false },
  } as unknown as AccountStore;
  const native: Provider = {
    id: providerId, name: "Codex", auth: { oauth: {} as Provider["auth"]["oauth"] },
    getModels: () => [routedModel],
    stream: () => { throw new Error("not called"); },
    streamSimple: () => { throw new Error("not called"); }
  };
  const quotaFetcher = async () => {
    probes++;
    await new Promise<void>(resolve => { outstanding.push(resolve); });
    return { fiveHour: { used: 25 } };
  };
  let policy: AccountRoutingSettings = { mode: "round-robin", accounts: [] };
  const router = new AccountRouter(fakeStore, () => policy, Date.now, quotaFetcher);
  const published: Array<{ account: string; provider: string; used?: number }> = [];
  router.onRoute = (account, provider, health) => published.push({ account, provider, used: health.quota?.fiveHour?.used });
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let afterSwitch = 0;
  try {
    const result = await Promise.race([
      router.wrap(native).streamSimple(routedModel, context).result(),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error("quota probe blocked account routing")), 1000);
      })
    ]);
    assert.equal(result.stopReason, "stop");
    assert.equal(checked, 1, "only the winning account's catalog is validated");
    assert.equal(maximum, 1, "catalogs are validated one at a time in preference order");
    assert.ok(probes > 0, "quota probes still run without gating the model request");
    assert.equal((await router.wrap(native).streamSimple(routedModel, context).result()).stopReason, "stop");
    afterSwitch = published.length;
    assert.equal(published.at(-1)?.account, "pool-1", "round-robin switches the displayed account");
  } finally {
    if (timeout) clearTimeout(timeout);
    for (const release of outstanding) release();
  }
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.ok(published.slice(afterSwitch).some(status => status.account === "pool-1" && status.provider === providerId && status.used === 25),
    "the selected account publishes its async quota when the probe completes");
  assert.equal(published.slice(afterSwitch).some(status => status.account === "pool-0"), false,
    "the previous account's late quota cannot overwrite the selected account");
  const beforeRefresh = published.length;
  await router.refreshActiveQuota(providerId);
  assert.equal(published.length, beforeRefresh + 1, "a fresh shared snapshot is republished after statuses are cleared");
  const publicationCount = published.length;
  policy = { mode: "sticky", accounts: ["pool-0"], pinned: { [providerId]: "pool-0" } };
  const probeCount = probes;
  await router.refreshActiveQuota(providerId);
  assert.equal(probes, probeCount, "idle refresh skips an account excluded by the changed policy");
  assert.equal(published.length, publicationCount, "a stale selected account is not republished after policy changes");
});


test("automatic selection respects routing off; explicit pin is the opt-in", async t => {
  const f = fixture(t);
  let policy: AccountRoutingSettings = { mode: "off", accounts: [] };
  const accounts = new Accounts({} as never, () => policy, next => { policy = next; }, f.directory);
  const ctx = { ui: { notify() {} },
    modelRegistry: { getAll: () => [], getProvider: () => undefined, refresh: async () => {} } };
  accounts.pin("openai", undefined, ctx as never);
  assert.deepEqual(policy, { mode: "off", accounts: [] }, "hub Automatic row is a no-op while routing is off");
  await accounts.command("auto openai", ctx as never);
  assert.equal(policy.mode, "off", "CLI automatic also preserves off");
  accounts.pin("openai", "a", ctx as never);
  assert.equal(policy.mode, "sticky", "explicit account pin enables routing");
  assert.deepEqual(policy.pinned, { openai: "a" });
  await accounts.command("mode off", ctx as never);
  accounts.pin("openai", undefined, ctx as never);
  assert.equal(policy.mode, "off");
  assert.equal(policy.pinned, undefined);
});

test("stale quota from old OAuth credentials cannot return after logout or reconnect", { timeout: 10000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "pi-jar-quota-race-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = new AccountStore(directory);
  const providerId = "openai-codex";
  const codexModel: Model<Api> = { ...model, provider: providerId };
  store.reserve("work");
  store.save({ version: 1, name: "work", provider: providerId, auth: "oauth" });
  const authPath = join(store.root, "work", "auth.json");
  const signedIn = (token: string) => JSON.stringify({ [providerId]: { type: "oauth", access: token, refresh: token, expires: 1 } });
  writeFileSync(authPath, signedIn("old-token"), { mode: 0o600 });
  store.models = async () => ({
    getAuth: async () => ({ auth: { apiKey: "fake-token" }, source: "oauth" }),
    getAllAvailable: async () => [codexModel],
    streamSimple: () => {
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "done", reason: "stop", message: { ...message("ok"), provider: providerId, model: codexModel.id } });
      stream.end();
      return stream;
    }
  }) as never;
  const provider: Provider = {
    id: providerId, name: "Test Codex", auth: { oauth: {} as Provider["auth"]["oauth"] },
    getModels: () => [codexModel],
    stream: () => { throw new Error("unused"); },
    streamSimple: () => { throw new Error("unused"); }
  };
  const policy: AccountRoutingSettings = { mode: "quota-first", accounts: [] };
  let startFirst!: () => void, releaseFirst!: (quota: { fiveHour: { used: number } }) => void;
  const firstStarted = new Promise<void>(resolve => { startFirst = resolve; });
  const router = new AccountRouter(store, () => policy, Date.now, async () => {
    startFirst();
    return new Promise(resolve => { releaseFirst = resolve; });
  });
  assert.equal((await router.wrap(provider).streamSimple(codexModel, context).result()).stopReason, "stop");
  await firstStarted;
  router.invalidate("work");
  await store.logout("work");
  assert.equal(store.hasCredentials(store.list()[0]!), false);
  releaseFirst({ fiveHour: { used: 100 } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(store.health("work").quota, undefined, "invalidated runtime cannot resurrect exhausted limits");

  // Reconnect with a different identity; the provider ID and account name
  // stay the same, but a new credential generation is persisted.
  writeFileSync(authPath, signedIn("new-token"), { mode: 0o600 });
  store.resetHealthForCredentialChange("work");
  let startOther!: () => void, releaseOther!: (quota: { fiveHour: { used: number } }) => void;
  const otherStarted = new Promise<void>(resolve => { startOther = resolve; });
  const otherProcess = new AccountRouter(store, () => policy, Date.now, async () => {
    startOther();
    return new Promise(resolve => { releaseOther = resolve; });
  });
  assert.equal((await otherProcess.wrap(provider).streamSimple(codexModel, context).result()).stopReason, "stop");
  await otherStarted;
  store.resetHealthForCredentialChange("work"); // another process changes credentials, without invalidating router
  releaseOther({ fiveHour: { used: 100 } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(store.health("work").quota, undefined, "persistent epoch prevents cross-process stale writes");
  assert.ok(store.health("work").credentialGeneration);
  const publications: Array<number | undefined> = [];
  otherProcess.onRoute = (_name, _provider, health) => publications.push(health.quota?.fiveHour?.used);
  await otherProcess.refreshActiveQuota(providerId);
  assert.deepEqual(publications, [undefined], "idle refresh clears the old route after a cross-process credential change");
});

test("an account whose credential check throws is skipped and reported, not fatal", async t => {
  const f = fixture(t);
  const original = f.store.hasCredentials.bind(f.store);
  f.store.hasCredentials = account => {
    if (account.name === "a") throw new Error("unsafe permissions");
    return original(account);
  };
  const routed = f.router.wrap(f.provider);
  const result = await routed.streamSimple(model, context).result();
  assert.equal(result.stopReason, "stop");
  assert.deepEqual(f.calls, ["key-b"]);

  f.store.hasCredentials = () => { throw new Error("unsafe permissions"); };
  const failed = await routed.streamSimple(model, context).result();
  assert.equal(failed.stopReason, "error");
  assert.match(failed.errorMessage ?? "", /unreadable credentials: a, b/);
});

test("a late 429 cannot cool down an identity reconnected under the same label", async t => {
  const f = fixture(t);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let dispatched!: () => void;
  const sent = new Promise<void>(resolve => { dispatched = resolve; });
  const slow: Provider = { ...f.provider,
    streamSimple: (m, c, options) => f.provider.streamSimple(m, c, { ...options,
      onResponse: async (response, selected) => { dispatched(); await gate; await options?.onResponse?.(response, selected); } }) };
  f.fail(429);
  const pending = f.router.wrap(slow).streamSimple(model, context).result();
  await sent;
  // Another Pi process signs "a" out and reconnects a different identity: a new generation, clean health.
  f.store.resetHealthForCredentialChange("a");
  release();
  await pending;
  assert.equal(f.store.health("a").blockedUntil, undefined, "the old identity's 429 was not applied to the new one");
  assert.ok(f.store.health("a").credentialGeneration);
});

test("a hung catalog check is skipped after its time limit instead of blocking later accounts", { timeout: 10000 }, async () => {
  const providerId = "openai-codex";
  const routedModel: Model<Api> = { ...model, provider: providerId };
  const definitions = ["slow", "fast"].map(name => ({ version: 1 as const, name, provider: providerId, auth: "oauth" as const }));
  const used: string[] = [];
  let slowChecks = 0;
  const fakeStore = {
    list: () => definitions,
    hasCredentials: () => true,
    health: () => ({}),
    updateHealth: (_name: string, change: (health: object) => object) => change({}),
    ensureCredentialGeneration: () => {},
    models: (account: { name: string }) => Promise.resolve({
      getAuth: async () => ({ auth: { apiKey: "unused" }, source: "oauth" }),
      // The hung account never answers and ignores its abort signal.
      getAllAvailable: account.name === "slow" ? () => { slowChecks++; return new Promise<never>(() => {}); } : async () => [routedModel],
      streamSimple: () => {
        used.push(account.name);
        const stream = createAssistantMessageEventStream();
        stream.push({ type: "done", reason: "stop", message: { ...message("routed"), provider: providerId, model: routedModel.id } });
        stream.end();
        return stream;
      }
    }),
    continuityOptions: (_provider: string, options: SimpleStreamOptions | undefined) => options,
    continuity: { binding: () => undefined, hasRoutedHistory: () => false },
  } as unknown as AccountStore;
  const native: Provider = {
    id: providerId, name: "Codex", auth: { oauth: {} as Provider["auth"]["oauth"] },
    getModels: () => [routedModel],
    stream: () => { throw new Error("not called"); },
    streamSimple: () => { throw new Error("not called"); }
  };
  const router = new AccountRouter(fakeStore, () => ({ mode: "sticky", accounts: [] }), Date.now, async () => ({ fiveHour: { used: 0 } }), 50);
  const routed = router.wrap(native);
  const started = Date.now();
  assert.equal((await routed.streamSimple(routedModel, context).result()).stopReason, "stop");
  assert.ok(Date.now() - started < 2000, "first preferred account did not block the request");
  assert.equal((await routed.streamSimple(routedModel, context).result()).stopReason, "stop");
  assert.deepEqual(used, ["fast", "fast"]);
  assert.equal(slowChecks, 1, "the hung account is cooled down, not re-probed on every request");
});

test("hasCredentials requires an OAuth entry for the account's provider", async t => {
  const directory = mkdtempSync(join(tmpdir(), "pi-jar-creds-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = new AccountStore(directory);
  store.reserve("work");
  store.save({ version: 1, name: "work", provider: "openai-codex", auth: "oauth" });
  const account = store.list()[0]!;
  const authPath = join(store.root, "work", "auth.json");
  const states: Array<[string, boolean]> = [
    ["{}", false],
    [JSON.stringify({ anthropic: { type: "oauth", access: "x" } }), false],
    [JSON.stringify({ "openai-codex": { type: "api_key", key: "x" } }), false],
    [JSON.stringify({ "openai-codex": { type: "oauth" } }), false],
    [JSON.stringify({ "openai-codex": { type: "oauth", access: "x", refresh: "y" } }), false],
    [JSON.stringify({ "openai-codex": { type: "oauth", access: "x", refresh: 1, expires: 1 } }), false],
    [JSON.stringify({ "openai-codex": { type: "oauth", access: "x", refresh: "y", expires: "soon" } }), false],
    [JSON.stringify({ "openai-codex": { type: "oauth", access: "x", refresh: "y", expires: 1 } }), true]
  ];
  for (const [content, expected] of states) {
    writeFileSync(authPath, content, { mode: 0o600 });
    assert.equal(store.hasCredentials(account), expected, content);
  }
  writeFileSync(authPath, "not json", { mode: 0o600 });
  assert.throws(() => store.hasCredentials(account), /unreadable credential file/);

  // Pinning refuses an account whose auth file holds no credential for its provider.
  writeFileSync(authPath, "{}", { mode: 0o600 });
  let policy: AccountRoutingSettings = { mode: "sticky", accounts: [] };
  const accounts = new Accounts({} as never, () => policy, next => { policy = next; }, directory);
  assert.throws(() => accounts.pin("openai-codex", "work", { ui: { notify() {} } } as never), /no available credentials/);
});

test("a label re-created under another provider in another process gets a fresh runtime", async t => {
  const f = fixture(t);
  const other: Model<Api> = { ...model, provider: "other", id: "other-model" };
  const built: string[] = [];
  const realModels = f.store.models.bind(f.store);
  f.store.models = ((account: { name: string; provider: string }, provider: Provider) => {
    built.push(`${account.name}:${account.provider}`);
    return realModels(account as never, provider);
  }) as never;
  const router = new AccountRouter(f.store, () => ({ mode: "sticky", accounts: [] }));
  await router.wrap(f.provider).streamSimple(model, context).result();
  assert.ok(built.includes("a:openai"));
  built.length = 0;

  // Another process removes "a" and re-creates it for a different provider.
  process.env.JAR_OTHER_A = "other-a";
  t.after(() => { delete process.env.JAR_OTHER_A; });
  f.store.remove("a");
  f.store.reserve("a");
  f.store.save({ version: 1, name: "a", provider: "other", auth: "env", env: "JAR_OTHER_A" });
  const calls: string[] = [];
  const otherProvider: Provider = { ...f.provider, id: "other", getModels: () => [other],
    streamSimple: (_m, _c, options) => {
      calls.push(options?.apiKey ?? "missing");
      const output = createAssistantMessageEventStream();
      output.push({ type: "done", reason: "stop", message: { ...message("ok"), provider: "other", model: "other-model" } });
      output.end();
      return output;
    } };
  assert.equal((await router.wrap(otherProvider).streamSimple(other, context).result()).stopReason, "stop");
  assert.deepEqual(calls, ["other-a"]);
  assert.ok(built.includes("a:other"), "the stale runtime was rebuilt, not reused");
  assert.equal(f.store.health("a").blockedUntil, undefined, "the new identity was not cooled down");
});

test("quota probes for a large pool run at most four at a time per provider and all complete", { timeout: 10000 }, async () => {
  const providerId = "openai-codex";
  const routedModel: Model<Api> = { ...model, provider: providerId };
  const definitions = Array.from({ length: 20 }, (_, index) => ({ version: 1 as const, name: `pool-${index}`, provider: providerId, auth: "oauth" as const }));
  const fakeStore = {
    list: () => definitions,
    hasCredentials: () => true,
    health: () => ({}),
    updateHealth: (_name: string, change: (health: object) => object) => change({}),
    ensureCredentialGeneration: () => {},
    models: () => Promise.resolve({
      getAuth: async () => ({ auth: { apiKey: "unused" }, source: "oauth" }),
      getAllAvailable: async () => [routedModel],
      streamSimple: () => {
        const stream = createAssistantMessageEventStream();
        stream.push({ type: "done", reason: "stop", message: { ...message("ok"), provider: providerId, model: routedModel.id } });
        stream.end();
        return stream;
      }
    }),
    continuityOptions: (_provider: string, options: SimpleStreamOptions | undefined) => options,
    continuity: { binding: () => undefined, hasRoutedHistory: () => false },
  } as unknown as AccountStore;
  const native: Provider = { id: providerId, name: "Codex", auth: { oauth: {} as Provider["auth"]["oauth"] }, getModels: () => [routedModel],
    stream: () => { throw new Error("unused"); }, streamSimple: () => { throw new Error("unused"); } };
  let active = 0, maximum = 0, finished = 0;
  const quotaFetcher = async () => {
    active++; maximum = Math.max(maximum, active);
    await new Promise(resolve => setTimeout(resolve, 10));
    active--; finished++;
    return { fiveHour: { used: 10 } };
  };
  const router = new AccountRouter(fakeStore, () => ({ mode: "round-robin", accounts: [] }), Date.now, quotaFetcher);
  assert.equal((await router.wrap(native).streamSimple(routedModel, context).result()).stopReason, "stop");
  for (let wait = 0; wait < 200 && finished < 20; wait++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(finished, 20, "queued probes all run");
  assert.ok(maximum <= 4 && maximum > 1, `concurrency stayed bounded (${maximum})`);
});

test("a label re-created for the same provider gets a new identity epoch, so old in-flight results are discarded", async t => {
  const f = fixture(t);
  const first = f.store.health("a").credentialGeneration;
  assert.ok(first, "creating an account allocates a credential generation");

  let release!: () => void, dispatched!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const sent = new Promise<void>(resolve => { dispatched = resolve; });
  const slow: Provider = { ...f.provider,
    streamSimple: (m, c, options) => f.provider.streamSimple(m, c, { ...options,
      onResponse: async (response, selected) => { dispatched(); await gate; await options?.onResponse?.(response, selected); } }) };
  f.fail(429);
  const pending = f.router.wrap(slow).streamSimple(model, context).result(); // process A, request in flight on "a"
  await sent;
  // Process B removes "a" and creates a different subscription under the same label and provider.
  const other = new AccountStore(f.directory);
  other.remove("a");
  other.reserve("a");
  other.save({ version: 1, name: "a", provider: "openai", auth: "env", env: "JAR_TEST_A" });
  assert.notEqual(other.health("a").credentialGeneration, first);
  release();
  await pending;
  assert.equal(other.health("a").blockedUntil, undefined, "the old identity's late 429 did not cool down the replacement");
});

test("an account created before identity epochs existed is given one on first use", async t => {
  const f = fixture(t);
  f.store.saveHealth("b", {}); // legacy: no credentialGeneration
  assert.equal(f.store.health("b").credentialGeneration, undefined);
  await f.router.wrap(f.provider).streamSimple(model, context).result();
  assert.ok(f.store.health("b").credentialGeneration);
});

/** Installs `policy` over a configured account while Pi's own login ("missing" key) is available, then sends one request. */
async function requestUnderPolicy(t: TestContext, policy: AccountRoutingSettings, withAccounts = true) {
  const f = fixture(t);
  const directory = withAccounts ? f.directory : mkdtempSync(join(tmpdir(), "pi-jar-no-accounts-"));
  t.after(() => { if (!withAccounts) rmSync(directory, { recursive: true, force: true }); });
  const registered = new Map<string, Provider>();
  const accounts = new Accounts({ registerProvider: (provider: Provider) => registered.set(provider.id, provider) } as never,
    () => policy, () => {}, directory);
  const ctx = { hasUI: false, modelRegistry: { getAll: () => [model], getProvider: () => f.provider, refresh: async () => {} }, ui: { notify() {} } };
  await accounts.ready(ctx as never);
  const provider = registered.get("openai") ?? f.provider;
  const result = await provider.streamSimple(model, context).result();
  return { result, primaryCalls: f.calls, accounts };
}

test("account routing only replaces quota lookup for wrapped providers", async t => {
  const { accounts } = await requestUnderPolicy(t, { mode: "sticky", accounts: [] });
  assert.equal(accounts.routesProvider("openai"), true);
  assert.equal(accounts.routesProvider("anthropic"), false, "native providers retain their own quota lookup");
});

for (const [label, value] of [
  ["a malformed pin", { mode: "sticky", accounts: ["a"], pinned: { openai: "../bad" } }],
  ["a malformed allowlist", { mode: "sticky", accounts: ["Not A Name"] }],
  ["an unknown mode", { mode: "bogus", accounts: [] }],
  ["a non-object policy", "sticky"],
  ["an empty stored lock reason", { mode: "sticky", accounts: ["a"], invalid: "" }],
  ["a whitespace-only lock reason", { mode: "sticky", accounts: ["a"], invalid: "   " }],
  ["a null lock marker", { mode: "sticky", accounts: ["a"], invalid: null }],
  ["a non-string lock marker", { mode: "sticky", accounts: ["a"], invalid: 0 }]
] as const) {
  test(`${label} in a present routing policy blocks requests instead of using Pi's primary login`, async t => {
    const policy = parseAccountRouting(value);
    assert.ok(policy.invalid, "the malformed policy is flagged, not reset to off");
    assert.deepEqual(parseAccountRouting(JSON.parse(JSON.stringify(policy))).invalid, policy.invalid, "the lock survives save and reload");
    const { result, primaryCalls } = await requestUnderPolicy(t, policy);
    assert.equal(result.stopReason, "error");
    assert.match(result.errorMessage ?? "", /unsafe/);
    assert.deepEqual(primaryCalls, [], "no request reached the provider with Pi's primary credential");
  });
}

test("a stored lock marker with an empty reason cannot widen a restricted allowlist to every account", async t => {
  // Two accounts and a primary login are available; the restricted policy named only "a".
  const policy = parseAccountRouting({ mode: "sticky", accounts: ["a"], invalid: "" });
  assert.equal(isUnsafeRouting(policy), true);
  assert.deepEqual(policy.accounts, [], "the empty reason did not leave an unrestricted sticky policy");
  assert.ok(policy.invalid && policy.invalid.length > 0, "the marker is always a non-empty tag");
  assert.equal(unsafeAccountRouting("").invalid, "unspecified reason");
  const { result, primaryCalls } = await requestUnderPolicy(t, policy);
  assert.equal(result.stopReason, "error");
  assert.deepEqual(primaryCalls, [], "neither unrestricted account routing nor the primary login served the request");
});

test("an absent routing policy stays off and uses Pi's own login", async t => {
  const { result, primaryCalls } = await requestUnderPolicy(t, parseAccountRouting(undefined));
  assert.equal(result.stopReason, "stop");
  assert.deepEqual(primaryCalls, ["missing"]);
});

test("a corrupt profiles file with no legacy settings locks routing", async t => {
  const f = fixture(t);
  writeFileSync(join(f.directory, PROFILE_FILE), "{ not json");
  let failure: unknown;
  try { new ProfileStore(f.directory); } catch (error) { failure = error; }
  assert.ok(failure instanceof ProfileLoadError);
  assert.equal(existsSync(join(f.directory, SETTINGS_FILE)), false);
  const settings = settingsAfterProfileFailure(f.directory, failure);
  assert.ok(settings.accountRouting.invalid);
  const { result, primaryCalls } = await requestUnderPolicy(t, settings.accountRouting);
  assert.equal(result.stopReason, "error");
  assert.deepEqual(primaryCalls, []);
  // Failures that are not about the profiles file keep the plain legacy settings.
  assert.deepEqual(settingsAfterProfileFailure(f.directory, new Error("theme unavailable")).accountRouting, { mode: "off", accounts: [] });
});

for (const [label, content] of [["malformed JSON", "{ not json"], ["an unknown version", JSON.stringify({ version: 2 })], ["a non-object", "[]"]] as const) {
  test(`corrupt legacy settings (${label}) lock routing`, async t => {
    const f = fixture(t);
    writeFileSync(join(f.directory, SETTINGS_FILE), content);
    const settings = loadVisualSettings(f.directory);
    assert.ok(settings.accountRouting.invalid);
    const { result, primaryCalls } = await requestUnderPolicy(t, settings.accountRouting);
    assert.equal(result.stopReason, "error");
    assert.deepEqual(primaryCalls, []);
  });
}

test("a fresh install without settings files is unaffected", t => {
  const directory = mkdtempSync(join(tmpdir(), "pi-jar-fresh-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  assert.deepEqual(loadVisualSettings(directory).accountRouting, { mode: "off", accounts: [] });
});

test("an unsafe policy with no accounts configured does not lock Pi out of its only login", async t => {
  const { result, primaryCalls } = await requestUnderPolicy(t, parseAccountRouting("sticky"), false);
  assert.equal(result.stopReason, "stop");
  assert.deepEqual(primaryCalls, ["missing"]);
});

test("an unsafe policy is reset only by an explicit mode choice; pin and use refuse until then", async t => {
  const f = fixture(t);
  let policy = parseAccountRouting({ mode: "sticky", accounts: ["a"], pinned: { openai: "../bad" } });
  const notices: string[] = [];
  const accounts = new Accounts({ registerProvider() {} } as never, () => policy, next => { policy = next; }, f.directory);
  const ctx = { hasUI: false, ui: { notify: (text: string) => notices.push(text) },
    modelRegistry: { getAll: () => [], getProvider: () => undefined, refresh: async () => {} } };
  assert.throws(() => accounts.pin("openai", "a", ctx as never), /unsafe/);
  await assert.rejects(() => accounts.command("use all", ctx as never), /unsafe/);
  await accounts.command("list", ctx as never);
  assert.match(notices.at(-1) ?? "", /BLOCKED, unsafe policy/);
  await accounts.command("mode off", ctx as never);
  assert.deepEqual(policy, { mode: "off", accounts: [] }, "the bad fields were dropped, not inherited");
});

for (const [label, policy, blocked] of [
  ["enabled", { mode: "sticky", accounts: [] }, true],
  ["unsafe", parseAccountRouting({ mode: "invalid" }), true],
  ["disabled", { mode: "off", accounts: [] }, false],
] as const) {
  test(`native discovery failure keeps ${label} routing safe`, async t => {
    const f = fixture(t);
    const registered = new Map<string, Provider>();
    const accounts = new Accounts({ registerProvider: (provider: Provider) => registered.set(provider.id, provider) } as never,
      () => policy as AccountRoutingSettings, () => {}, f.directory);
    const ctx = { hasUI: false, modelRegistry: { getAll: () => [model], getProvider: () => f.provider, refresh: async () => {} }, ui: { notify() {} } };
    const discover = accounts.store.discoverNativeAccounts.bind(accounts.store);
    accounts.store.discoverNativeAccounts = async () => { throw new Error("discovery failed"); };

    await assert.rejects(() => accounts.ready(ctx as never), /discovery failed/);
    const provider = registered.get("openai") ?? f.provider;
    const result = await provider.streamSimple(model, context).result();
    if (blocked) {
      assert.equal(result.stopReason, "error");
      assert.match(result.errorMessage ?? "", /discovery failed/);
      assert.deepEqual(f.calls, []);
    } else {
      assert.equal(result.stopReason, "stop");
      assert.deepEqual(f.calls, ["missing"]);
    }

    accounts.store.discoverNativeAccounts = discover;
    await accounts.ready(ctx as never);
    if (isUnsafeRouting(policy as AccountRoutingSettings)) {
      assert.match(accounts.router.configurationError ?? "", /unsafe/);
    } else {
      assert.equal(accounts.router.configurationError, undefined);
    }
  });
}

test("an unreadable inherited policy locks the child instead of failing the extension load", () => {
  const previous = process.env[ACCOUNT_ROUTING_ENV];
  process.env[ACCOUNT_ROUTING_ENV] = "{ not json";
  try { assert.ok(inheritedAccountRouting()?.invalid); }
  finally { if (previous === undefined) delete process.env[ACCOUNT_ROUTING_ENV]; else process.env[ACCOUNT_ROUTING_ENV] = previous; }
});

// ---- Dynamic model catalog (issue #22) ----
const CODEX = "openai-codex";
const newModel: Model<Api> = { ...model, provider: CODEX, id: "gpt-6.2-sol", api: "openai-codex-responses" };
interface CatalogAccount { name: string; catalog: () => Model<Api>[]; refresh?: () => Promise<{ aborted: boolean; errors: Map<string, Error> }> }
function catalogRouter(accounts: CatalogAccount[], settings: AccountRoutingSettings = { mode: "sticky", accounts: [] }, now: () => number = Date.now) {
  const used: string[] = [];
  const refreshes: string[] = [];
  const definitions = accounts.map(account => ({ version: 1 as const, name: account.name, provider: CODEX, auth: "oauth" as const }));
  const fakeStore = {
    list: () => definitions,
    hasCredentials: () => true,
    health: () => ({}),
    updateHealth: (_name: string, change: (health: object) => object) => change({}),
    ensureCredentialGeneration: () => {},
    models: (definition: { name: string }) => {
      const account = accounts.find(item => item.name === definition.name)!;
      return Promise.resolve({
        getAuth: async () => ({ auth: { apiKey: "unused" }, source: "oauth" }),
        getAllAvailable: async () => account.catalog(),
        refresh: async () => {
          refreshes.push(account.name);
          return account.refresh ? account.refresh() : { aborted: false, errors: new Map<string, Error>() };
        },
        streamSimple: () => {
          used.push(account.name);
          const stream = createAssistantMessageEventStream();
          stream.push({ type: "done", reason: "stop", message: { ...message("routed"), provider: CODEX, model: newModel.id } });
          stream.end();
          return stream;
        }
      });
    },
    continuityOptions: (_provider: string, options: SimpleStreamOptions | undefined) => options,
    continuity: { binding: () => undefined, hasRoutedHistory: () => false },
  } as unknown as AccountStore;
  const native: Provider = {
    id: CODEX, name: "Codex", auth: { oauth: {} as Provider["auth"]["oauth"] },
    getModels: () => [newModel],
    stream: () => { throw new Error("not called"); },
    streamSimple: () => { throw new Error("not called"); }
  };
  const router = new AccountRouter(fakeStore, () => settings, now, async () => ({ fiveHour: { used: 0 } }), 200);
  return { router, routed: router.wrap(native), native, used, refreshes };
}

test("a stale account catalog recovers a newly released model after one refresh", async () => {
  let released = false;
  const { routed, used, refreshes } = catalogRouter([{
    name: "a", catalog: () => released ? [newModel] : [],
    refresh: async () => { released = true; return { aborted: false, errors: new Map() }; }
  }]);
  assert.equal((await routed.streamSimple(newModel, context).result()).stopReason, "stop");
  assert.deepEqual(used, ["a"]);
  assert.deepEqual(refreshes, ["a"]);
});

test("catalog misses refresh at most once per interval and report per-account reasons", async () => {
  let clock = 1_000_000;
  const { routed, refreshes } = catalogRouter([
    { name: "a", catalog: () => [] },
    { name: "b", catalog: () => [{ ...newModel, api: "openai-completions" }] }
  ], { mode: "sticky", accounts: [] }, () => clock);
  const first = await routed.streamSimple(newModel, context).result();
  assert.equal(first.stopReason, "error");
  assert.match(first.errorMessage!, /a: model missing from the account's catalog/);
  assert.match(first.errorMessage!, /b: API\/type mismatch \(account catalog offers openai-completions\/chat; request uses openai-codex-responses\/chat\)/);
  assert.deepEqual(refreshes.sort(), ["a", "b"]);
  await routed.streamSimple(newModel, context).result();
  assert.equal(refreshes.length, 2, "a repeated miss inside the interval does not hit the network again");
  clock += 31_000;
  await routed.streamSimple(newModel, context).result();
  assert.equal(refreshes.length, 4, "negative results are not cached past the interval");
});

test("a failed refresh is reported without blocking a healthy account", async () => {
  const { routed, used } = catalogRouter([
    { name: "broken", catalog: () => [], refresh: async () => { throw new Error("secret-token-xyz"); } },
    { name: "healthy", catalog: () => [newModel] }
  ]);
  assert.equal((await routed.streamSimple(newModel, context).result()).stopReason, "stop");
  assert.deepEqual(used, ["healthy"]);
  const { routed: onlyBroken } = catalogRouter([
    { name: "broken", catalog: () => [], refresh: async () => { throw new Error("secret-token-xyz"); } }
  ]);
  const failed = await onlyBroken.streamSimple(newModel, context).result();
  assert.match(failed.errorMessage!, /broken: model missing from the account's catalog; refresh failed or timed out/);
  assert.doesNotMatch(failed.errorMessage!, /secret-token-xyz/);
});

test("rejections name profile exclusions and pins, and never route to an excluded account", async () => {
  const accounts = [{ name: "a", catalog: () => [newModel] }, { name: "b", catalog: () => [newModel] }, { name: "c", catalog: () => [newModel] }];
  const allowlisted = catalogRouter(accounts, { mode: "sticky", accounts: ["a"] });
  assert.equal((await allowlisted.routed.streamSimple(newModel, context).result()).stopReason, "stop");
  assert.deepEqual(allowlisted.used, ["a"]);
  const pinned = catalogRouter([{ name: "a", catalog: () => [] }, { name: "b", catalog: () => [newModel] }],
    { mode: "sticky", accounts: ["a"], pinned: { [CODEX]: "a" } });
  const failed = await pinned.routed.streamSimple(newModel, context).result();
  assert.equal(failed.stopReason, "error");
  assert.match(failed.errorMessage!, /b: excluded by profile allowlist/);
  assert.deepEqual(pinned.used, [], "the allowed pinned account lacks the model and the excluded one is never used");
});

test("refreshModels refreshes every account of a provider and reports per-account status", async () => {
  let released = false;
  const { router, native, routed, used } = catalogRouter([
    { name: "a", catalog: () => released ? [newModel] : [], refresh: async () => { released = true; return { aborted: false, errors: new Map() }; } },
    { name: "b", catalog: () => [], refresh: async () => ({ aborted: false, errors: new Map([[CODEX, new Error("boom")]]) }) }
  ]);
  const reports = await router.refreshModels(CODEX, native);
  assert.deepEqual(reports, [
    { account: "a", status: "refreshed", ok: true },
    { account: "b", status: "refresh failed (provider discovery error)", ok: false }
  ]);
  assert.equal((await routed.streamSimple(newModel, context).result()).stopReason, "stop");
  assert.deepEqual(used, ["a"]);
  assert.ok(router.status().every(entry => entry.catalogRefreshedAt !== undefined));
});

test("manual refresh clears a real catalog-failure cooldown without advancing the clock", async () => {
  let broken = true;
  const clock = 5_000_000;
  const { router, native, routed, used } = catalogRouter([{
    name: "a", catalog: () => { if (broken) throw new Error("discovery down"); return [newModel]; }
  }], { mode: "sticky", accounts: [] }, () => clock);
  const first = await routed.streamSimple(newModel, context).result();
  assert.match(first.errorMessage!, /a: model catalog lookup failed or timed out/);
  const second = await routed.streamSimple(newModel, context).result();
  assert.match(second.errorMessage!, /a: model catalog lookup failed or timed out; retrying shortly/, "the account stays excluded during its cooldown");
  assert.deepEqual(used, []);
  broken = false;
  assert.deepEqual(await router.refreshModels(CODEX, native), [{ account: "a", status: "refreshed", ok: true }]);
  assert.equal((await routed.streamSimple(newModel, context).result()).stopReason, "stop", "routes again immediately");
  assert.deepEqual(used, ["a"]);
});

test("concurrent refreshes of one account share a single discovery", async () => {
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const { router, native, refreshes } = catalogRouter([{
    name: "a", catalog: () => [newModel],
    refresh: async () => { await gate; return { aborted: false, errors: new Map() }; }
  }]);
  const calls = [router.refreshModels(CODEX, native), router.refreshModels(CODEX, native), router.refreshModels(CODEX, native)];
  await new Promise(resolve => setTimeout(resolve, 20));
  finish();
  const results = await Promise.all(calls);
  assert.equal(refreshes.length, 1);
  assert.ok(results.every(report => report[0]!.status === "refreshed"));
});

test("a hung discovery on a preferred account never delays a healthy fallback", async () => {
  const never = () => new Promise<never>(() => {});
  const { routed, used, refreshes } = catalogRouter([
    { name: "stale", catalog: () => [], refresh: never },
    { name: "healthy", catalog: () => [newModel] }
  ]);
  const started = Date.now();
  assert.equal((await routed.streamSimple(newModel, context).result()).stopReason, "stop");
  assert.ok(Date.now() - started < 150, "the fallback is served from catalogs alone, before any network discovery");
  assert.deepEqual(used, ["healthy"]);
  assert.deepEqual(refreshes, [], "no discovery runs while some account already serves the model");
});

test("when no account serves the model, hung discoveries run together and cost one timeout", async () => {
  const never = () => new Promise<never>(() => {});
  const { routed } = catalogRouter([
    { name: "a", catalog: () => [], refresh: never }, { name: "b", catalog: () => [], refresh: never }, { name: "c", catalog: () => [], refresh: never }
  ]);
  const started = Date.now();
  const failed = await routed.streamSimple(newModel, context).result();
  const elapsed = Date.now() - started;
  assert.equal(failed.stopReason, "error");
  assert.match(failed.errorMessage!, /a: model missing from the account's catalog; refresh failed or timed out/);
  assert.ok(elapsed < 500, `three hung discoveries took ${elapsed}ms; expected about one 200ms timeout`);
});

test("cancelling a request does not wait for an uncooperative discovery", async () => {
  const { routed } = catalogRouter([{ name: "a", catalog: () => [], refresh: () => new Promise<never>(() => {}) }]);
  const abort = new AbortController();
  const pending = routed.streamSimple(newModel, context, { signal: abort.signal }).result();
  setTimeout(() => abort.abort(), 30);
  const started = Date.now();
  const result = await pending;
  assert.equal(result.stopReason, "aborted");
  assert.ok(Date.now() - started < 150);
});

function sessionContext(f: ReturnType<typeof fixture>, registry: Model<Api>[], notices: { text: string; level: string }[], refreshOutcome: "ok" | "error" | "throw" = "ok") {
  const refreshCalls: unknown[] = [];
  const modelRegistry = {
    getAll: () => registry,
    getProvider: (id: string) => id === "openai" ? f.provider : undefined,
    refresh: async (options: unknown) => {
      refreshCalls.push(options);
      if (refreshOutcome === "throw") throw new Error("secret-token-xyz");
      if (refreshOutcome === "error") return { aborted: false, errors: new Map([["openai", new Error("secret-token-xyz")]]) };
      registry.push({ ...model, id: "brand-new-model" });
      return { aborted: false, errors: new Map<string, Error>() };
    }
  };
  const ctx = { ui: { notify: (text: string, level: string) => notices.push({ text, level }) }, modelRegistry };
  return { ctx: ctx as never, refreshCalls };
}

test("refresh publishes models missing from Pi's session registry using Pi's supported refresh", async t => {
  const f = fixture(t);
  const accounts = new Accounts({} as never, () => ({ mode: "sticky", accounts: [] }), () => {}, f.directory);
  const registry: Model<Api>[] = [model];
  const notices: { text: string; level: string }[] = [];
  const { ctx, refreshCalls } = sessionContext(f, registry, notices);
  assert.equal(registry.some(entry => entry.id === "brand-new-model"), false, "starts absent from the session registry");
  await accounts.refreshModels("openai", ctx);
  assert.deepEqual(refreshCalls, [{ providers: ["openai"], allowNetwork: true, force: true }]);
  assert.equal(registry.some(entry => entry.id === "brand-new-model"), true);
  assert.equal(notices[0]!.level, "info");
  assert.match(notices[0]!.text, /Pi model list refreshed/);
  assert.match(notices[0]!.text, /a \(openai\): models refreshed/);
});

test("a failed session-registry refresh is reported without secrets and warns", async t => {
  for (const outcome of ["error", "throw"] as const) {
    const f = fixture(t);
    const accounts = new Accounts({} as never, () => ({ mode: "sticky", accounts: [] }), () => {}, f.directory);
    const notices: { text: string; level: string }[] = [];
    const { ctx } = sessionContext(f, [model], notices, outcome);
    await accounts.refreshModels("openai", ctx);
    assert.equal(notices[0]!.level, "warning");
    assert.match(notices[0]!.text, /Pi model list refresh failed/);
    assert.doesNotMatch(notices[0]!.text, /secret-token-xyz/);
  }
});

test("bulk refresh skips an unavailable provider and still refreshes the healthy one", async t => {
  const f = fixture(t);
  process.env.JAR_TEST_G = "key-g";
  t.after(() => { delete process.env.JAR_TEST_G; });
  f.store.reserve("ghost-account");
  f.store.save({ version: 1, name: "ghost-account", provider: "aaa-ghost", auth: "env", env: "JAR_TEST_G" });
  const accounts = new Accounts({} as never, () => ({ mode: "sticky", accounts: [] }), () => {}, f.directory);
  const notices: { text: string; level: string }[] = [];
  const { ctx, refreshCalls } = sessionContext(f, [model], notices);
  await accounts.refreshModels(undefined, ctx);
  assert.equal(refreshCalls.length, 1, "the healthy provider is still refreshed");
  assert.equal(notices.length, 1);
  assert.equal(notices[0]!.level, "warning");
  assert.match(notices[0]!.text, /aaa-ghost: skipped, provider is not registered in Pi/);
  assert.match(notices[0]!.text, /a \(openai\): models refreshed/);
  await assert.rejects(accounts.refreshModels("aaa-ghost", ctx), /Unknown provider aaa-ghost/);
});

test("quota refresh reports unsupported providers instead of claiming success", async t => {
  const f = fixture(t);
  const accounts = new Accounts({} as never, () => ({ mode: "sticky", accounts: [] }), () => {}, f.directory);
  const notices: { text: string; level: string }[] = [];
  const { ctx } = sessionContext(f, [model], notices);
  await accounts.refreshModels("openai", ctx, true);
  assert.equal(notices[0]!.level, "warning");
  assert.match(notices[0]!.text, /a \(openai\): quota skipped: provider has no usage endpoint/);
  assert.doesNotMatch(notices[0]!.text, /re-checked/);
});

// ---- Quota reset detection ----
import { activeQuota, quotaWindowReset } from "../src/quota.ts";

test("windows whose reset time passed are dropped from a quota snapshot", () => {
  const quota = { fiveHour: { used: 100, resetsAt: 1000 }, week: { used: 40, resetsAt: 5000 } };
  assert.equal(quotaWindowReset(quota, 999), false);
  assert.equal(quotaWindowReset(quota, 1000), true);
  assert.equal(quotaWindowReset({ fiveHour: { used: 10 } }, 1e15), false, "a window without a reset time never expires");
  assert.deepEqual(activeQuota(quota, 2000), { week: { used: 40, resetsAt: 5000 } });
  assert.equal(activeQuota(quota, 6000), undefined);
  assert.equal(activeQuota(undefined, 1), undefined);
});

function quotaRouter(now: () => number, fetched: string[]) {
  const health = { credentialGeneration: "g", checkedAt: 900_000, quota: { fiveHour: { used: 100, resetsAt: 1_000_000 } } };
  const definition = { version: 1 as const, name: "a", provider: CODEX, auth: "oauth" as const };
  const fakeStore = {
    list: () => [definition],
    hasCredentials: () => true,
    health: () => health,
    updateHealth: (_name: string, change: (current: object) => object) => change(health),
    ensureCredentialGeneration: () => {},
    models: () => Promise.resolve({
      getAuth: async () => ({ auth: { apiKey: "unused" }, source: "oauth" }),
      getAllAvailable: async () => [newModel],
      streamSimple: () => {
        const stream = createAssistantMessageEventStream();
        stream.push({ type: "done", reason: "stop", message: { ...message("routed"), provider: CODEX, model: newModel.id } });
        stream.end();
        return stream;
      }
    }),
    continuityOptions: (_provider: string, options: SimpleStreamOptions | undefined) => options,
    continuity: { binding: () => undefined, hasRoutedHistory: () => false },
  } as unknown as AccountStore;
  const native: Provider = {
    id: CODEX, name: "Codex", auth: { oauth: {} as Provider["auth"]["oauth"] }, getModels: () => [newModel],
    stream: () => { throw new Error("not called"); }, streamSimple: () => { throw new Error("not called"); }
  };
  const fetcher = async () => { fetched.push("probe"); return { fiveHour: { used: 0, resetsAt: 9_000_000 } }; };
  const router = new AccountRouter(fakeStore, () => ({ mode: "sticky", accounts: [] }), now, fetcher, 200);
  return { router, routed: router.wrap(native), native };
}

test("a fresh snapshot is re-probed as soon as its window resets, but not on every request", async () => {
  let clock = 950_000;
  const fetched: string[] = [];
  const { routed } = quotaRouter(() => clock, fetched);
  await routed.streamSimple(newModel, context).result();
  assert.equal(fetched.length, 0, "inside the TTL and before the reset the snapshot is trusted");
  clock = 1_000_001;
  await routed.streamSimple(newModel, context).result();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(fetched.length, 1, "the reset triggers a probe without waiting for the TTL");
  await routed.streamSimple(newModel, context).result();
  assert.equal(fetched.length, 1, "the probe is rate-limited while the endpoint still reports the old window");
  clock += 31_000;
  await routed.streamSimple(newModel, context).result();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(fetched.length, 2);
});

test("refreshQuotaNow probes even when the snapshot is fresh", async () => {
  const fetched: string[] = [];
  const { router, native } = quotaRouter(() => 950_000, fetched);
  await router.refreshQuotaNow(CODEX, native);
  assert.equal(fetched.length, 1);
});

function quotaReportRouter(definitions: { name: string; auth: "oauth" | "env"; credentials: boolean }[], fetcher: () => Promise<unknown>) {
  const health = { credentialGeneration: "g" };
  const list = definitions.map(item => ({ version: 1 as const, name: item.name, provider: CODEX, auth: item.auth, env: item.auth === "env" ? "X" : undefined }));
  const fakeStore = {
    list: () => list,
    hasCredentials: (account: { name: string }) => definitions.find(item => item.name === account.name)!.credentials,
    health: () => health,
    updateHealth: (_name: string, change: (current: object) => object) => change(health),
    ensureCredentialGeneration: () => {},
    models: () => Promise.resolve({ getAuth: async () => ({ auth: { apiKey: "unused" }, source: "oauth" }) }),
    continuityOptions: (_provider: string, options: SimpleStreamOptions | undefined) => options,
    continuity: { binding: () => undefined, hasRoutedHistory: () => false },
  } as unknown as AccountStore;
  const native: Provider = {
    id: CODEX, name: "Codex", auth: { oauth: {} as Provider["auth"]["oauth"] }, getModels: () => [newModel],
    stream: () => { throw new Error("not called"); }, streamSimple: () => { throw new Error("not called"); }
  };
  const router = new AccountRouter(fakeStore, () => ({ mode: "sticky", accounts: [] }), Date.now, fetcher as never, 200);
  return { router, native };
}

test("quota refresh reports updated, failed, empty, env-only and signed-out accounts distinctly", async () => {
  const outcomes: Record<string, () => Promise<unknown>> = {
    updated: async () => ({ fiveHour: { used: 1 } }),
    failed: async () => { throw new Error("secret-token-xyz"); },
    empty: async () => undefined
  };
  for (const [key, expected] of [["updated", { status: "updated", ok: true }],
    ["failed", { status: "failed or timed out; provider limits still apply", ok: false }],
    ["empty", { status: "usage endpoint returned no limits", ok: false }]] as const) {
    const { router, native } = quotaReportRouter([{ name: "a", auth: "oauth", credentials: true }], outcomes[key]!);
    const reports = await router.refreshQuotaNow(CODEX, native);
    assert.deepEqual(reports, [{ account: "a", ...expected }], key);
    assert.doesNotMatch(JSON.stringify(reports), /secret-token-xyz/);
  }
  const { router, native } = quotaReportRouter([
    { name: "env", auth: "env", credentials: true }, { name: "out", auth: "oauth", credentials: false }
  ], async () => ({ fiveHour: { used: 1 } }));
  assert.deepEqual(await router.refreshQuotaNow(CODEX, native), [
    { account: "env", status: "skipped: usage lookup needs an OAuth login", ok: false },
    { account: "out", status: "skipped: not signed in or credential unreadable", ok: false }
  ]);
});

test("handoff is explicit and opens a blank native session without passing a parent or setup transcript", async t => {
  const f = fixture(t);
  let policy: AccountRoutingSettings = { mode: "sticky", accounts: [] };
  const accounts = new Accounts({} as never, () => policy, value => { policy = value; }, f.directory);
  let approved = false;
  let launches = 0;
  const ctx = { isIdle:()=>true,hasUI:true,ui:{confirm:async()=>approved,notify:()=>{}},
    newSession:async(options: {withSession?: (ctx:unknown)=>Promise<void>; parentSession?: string; setup?: unknown})=>{
      launches++;
      assert.equal(options.parentSession,undefined);
      assert.equal(options.setup,undefined);
      await options.withSession?.(ctx);
      return {cancelled:false};
    }
  };
  await accounts.command("handoff openai b",ctx as never);
  assert.equal(launches,0); assert.equal(policy.pinned,undefined);
  approved=true;
  await accounts.command("handoff openai b",ctx as never);
  assert.equal(launches,1); assert.equal((policy as AccountRoutingSettings).pinned?.openai,"b");
  // Headless, busy, and excluded accounts fail closed without launching a session or mutating policy.
  await assert.rejects(() => accounts.command("handoff openai b", { ...ctx, hasUI: false } as never), /idle interactive/);
  await assert.rejects(() => accounts.command("handoff openai b", { ...ctx, isIdle: () => false } as never), /idle interactive/);
  policy = { mode: "sticky", accounts: ["a"] };
  await assert.rejects(() => accounts.command("handoff openai b", ctx as never), /unavailable or excluded/);
  assert.equal(launches, 1);
  assert.equal(policy.pinned, undefined);
});

test("invalidated native account runtime drains in-flight dispatch before optional disposal", async t => {
  const f = fixture(t);
  const original = f.store.models.bind(f.store);
  const disposed: string[] = [];
  f.store.models = async (account, provider) => {
    const runtime = await original(account,provider);
    const disposable = runtime as typeof runtime & {dispose?: () => void | Promise<void>};
    const native = disposable.dispose?.bind(disposable);
    disposable.dispose = async () => { disposed.push(account.name); await native?.(); };
    return runtime;
  };
  let release!: () => void, sent!: () => void;
  const gate = new Promise<void>(resolve => { release=resolve; });
  const dispatched = new Promise<void>(resolve => { sent=resolve; });
  const provider: Provider = {...f.provider, streamSimple:(m,c,o)=>f.provider.streamSimple(m,c,{...o,onResponse:async(value,model)=>{
    sent(); await gate; await o?.onResponse?.(value,model);
  }})};
  const pending = f.router.wrap(provider).streamSimple(model,context).result();
  await dispatched;
  f.router.invalidate("a");
  assert.deepEqual(disposed,[]);
  release();
  await pending;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(disposed,["a"]);
  f.router.invalidate("a");
  assert.deepEqual(disposed,["a"]);
});

test("pin refuses to silently create a conflicting pin on a bound session and points to safe handoff", t => {
  const f = fixture(t);
  let settings: AccountRoutingSettings = {mode:"sticky",accounts:[]};
  const accounts = new Accounts({} as never,()=>settings, value=>{settings=value;},f.directory);
  const account = accounts.store.list().find(item=>item.name==="a")!;
  accounts.store.continuity.authorize(account,accounts.store.health("a").credentialGeneration,model,context,{sessionId:"session",apiKey:"key-a"});
  accounts.store.currentSession=()=>({id:"session",hasHistory:()=>true});
  assert.throws(
    () => accounts.pin("openai","b",{ui:{notify:()=>{}}} as never),
    /Current session is bound to openai\/a.*handoff/
  );
  assert.equal(settings.pinned, undefined, "profile pin must not be mutated into conflict with current session");
  assert.equal(accounts.store.continuity.binding("openai","session")?.account,"a");
});
