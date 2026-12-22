import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, readdirSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHmac } from "node:crypto";
import { AccountContinuity } from "../src/account-continuity.ts";
import type { AccountDefinition } from "../src/account-store.ts";
import type { Model, Api, AssistantMessage, TranscriptContext } from "@earendil-works/pi-ai";

const model = { provider: "openai-codex", id: "model", api: "openai-codex-responses", baseUrl: "https://example.invalid" } as Model<Api>;
const account = { version: 1, name: "a", provider: model.provider, auth: "oauth" } as AccountDefinition;
const msg = { role: "assistant", provider: model.provider, model: model.id, api: model.api, timestamp: 1, content: [{type:"thinking",thinking:"",thinkingSignature:"opaque"}] } as AssistantMessage;
const context = (...messages: AssistantMessage[]) => ({ messages }) as TranscriptContext;
function token(workspace: string, nonce: string) {
  return "header." + Buffer.from(JSON.stringify({iss:"test-issuer", sub:"same", "https://api.openai.com/auth":{chatgpt_account_id:workspace,chatgpt_user_id:"user"}, nonce})).toString("base64url") + ".signature";
}
test("session affinity persists and only verified identity replays provider state", t => {
  const root = mkdtempSync(join(tmpdir(), "jar-continuity-"));
  t.after(() => rmSync(root, {force:true,recursive:true}));
  const first = new AccountContinuity(root);
  const options = {sessionId:"one", apiKey:token("A","1")};
  const identity = first.authorize(account, "gen", model, context(), options);
  first.record(msg, identity);
  const next = new AccountContinuity(root);
  assert.equal(next.binding(model.provider,"one")?.account,"a");
  assert.equal(next.authorize(account,"gen",model,context(msg),{...options, apiKey:token("A","2")}), identity);
  const foreign = next.authorize(account,"gen",model,context(msg),{...options,apiKey:token("B","1")});
  assert.equal(next.portableContext(model,context(msg),foreign).messages.length,0);
  assert.throws(() => next.authorize({...account,name:"b"},"gen",model,context(msg),{...options}), /different account/);
  assert.notEqual(next.authorize(account,"replacement",model,context(),options),identity);
  assert.equal(next.hasRoutedHistory(model,context(msg),options),true);
  assert.equal(next.portableContext(model,context(msg),next.nativeIdentity(model,options)).messages.length,0);
  assert.equal(next.portableContext(model,context({...msg,timestamp:2}),identity).messages.length,0);
  const other = next.authorize({...account,name:"b"},"gen",model,context(msg),{apiKey:token("B","1")});
  assert.equal(next.portableContext(model,context(msg),other).messages.length,0);
  assert.equal(next.authorize(account,"gen",model,context(msg),{apiKey:token("A","2")}),identity);
  assert.equal(msg.content[0]?.type,"thinking");
  const files = readdirSync(join(root,".continuity-v1")).map(name=>readFileSync(join(root,".continuity-v1",name),"utf8")).join("\n");
  assert.ok(!files.includes("opaque") && !files.includes(options.apiKey) && !files.includes("test-issuer"));
});
test("opaque and environment key changes get distinct replay identity; separate session may choose new account", t => {
  const root = mkdtempSync(join(tmpdir(),"jar-continuity-"));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  const c = new AccountContinuity(root);
  const opaque = {...account,auth:"env" as const,env:"KEY"};
  c.authorize(opaque,"gen",model,context(),{sessionId:"a",apiKey:"secret-a"});
  assert.notEqual(c.authorize(opaque,"gen",model,context(),{sessionId:"a",apiKey:"secret-b"}),c.authorize(opaque,"gen",model,context(),{sessionId:"a",apiKey:"secret-a"}));
  assert.doesNotThrow(()=>c.authorize({...opaque,name:"b"},"gen",model,context(),{sessionId:"b",apiKey:"secret-b"}));
});

import { AccountStore } from "../src/account-store.ts";
import { AccountRouter } from "../src/account-router.ts";
import { createAssistantMessageEventStream, normalizeContext, type Provider, type SimpleStreamOptions } from "@earendil-works/pi-ai";
test("native runtime dispatch preserves session affinity and strips foreign replay state", async t => {
  const root = mkdtempSync(join(tmpdir(),"jar-account-dispatch-"));
  t.after(() => { rmSync(root,{recursive:true,force:true}); delete process.env.JAR_IDENTITY_TEST_A; delete process.env.JAR_IDENTITY_TEST_B; });
  process.env.JAR_IDENTITY_TEST_A = "first";
  process.env.JAR_IDENTITY_TEST_B = "second";
  const store = new AccountStore(root);
  const m = {...model,provider:"openai",api:"openai-responses",name:"Fixture",reasoning:true,input:["text"],contextWindow:1000,maxTokens:100,cost:{input:1,output:1,cacheRead:0,cacheWrite:0}} as Model<Api>;
  for (const [name,env] of [["a","JAR_IDENTITY_TEST_A"],["b","JAR_IDENTITY_TEST_B"]] as const) {
    store.reserve(name);store.save({name,provider:m.provider,version:1,auth:"env",env});
  }
  let seq = 0;
  let blocked = false;
  const dispatched: Array<{key:string|undefined; history:unknown}> = [];
  const provider:Provider = {
    id:"openai",name:"Fixture",auth:{apiKey:{name:"key",resolve:async()=>({auth:{apiKey:"native"}})}},getModels:()=>[m],
    stream:(model,context,options)=>provider.streamSimple(model,context,options as SimpleStreamOptions),
    streamSimple: (_model, ctx, options) => {
      dispatched.push({key:options?.apiKey,history:ctx.messages});
      const stream = createAssistantMessageEventStream();
      void (async () => {
        const usage = {input:2,output:1,cacheRead:3,cacheWrite:0,totalTokens:6,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}};
        if (blocked) {
          await options?.onResponse?.({status:429,headers:{"retry-after":"60"}},m);
          stream.push({type:"error",reason:"error",error:{...msg,provider:m.provider,api:m.api,model:m.id,content:[],stopReason:"error",usage:{...usage,totalTokens:0}}});
        } else {
          const response:AssistantMessage = {...msg,provider:m.provider,api:m.api,model:m.id,timestamp:++seq,usage,stopReason:"stop"};
          // Synthetic provider observation: older Pi may not emit this itself, but the ledger must
          // count only the native diagnostic shape when it is present, without retaining item IDs.
          Object.assign(response,{diagnostics:[{type:"openai_input_transformations",timestamp:seq,details:{transformations:[{type:"reasoning",id:"same-opaque-item",action:"removed",reason:"organization_mismatch"}]}}]});
          stream.push({type:"start",partial:response});stream.push({type:"done",reason:"stop",message:response});
        }
        stream.end();
      })();
      return stream;
    }
  };
  const ctx = (messages:AssistantMessage[] = []) => normalizeContext({messages:[{role:"user",content:"question",timestamp:1},...messages]});
  let router = new AccountRouter(store,()=>({mode:"round-robin",accounts:[]}));
  const first = await router.wrap(provider).streamSimple(m,ctx(),{sessionId:"one"}).result();
  assert.equal(first.stopReason,"stop");
  assert.equal(store.continuity.binding(m.provider,"one")?.account,"a");
  router = new AccountRouter(store,()=>({mode:"round-robin",accounts:[]}));
  const second = await router.wrap(provider).streamSimple(m,ctx([first]),{sessionId:"one"}).result();
  assert.equal(second.stopReason,"stop");
  assert.deepEqual(dispatched.map(d=>d.key),["first","first"]);
  assert.deepEqual(dispatched[1]?.history,ctx([first]).messages);
  store.currentSession = () => ({id:"one",hasHistory:()=>true});
  const auxiliary = await router.wrap(provider).streamSimple(m,ctx(),{sessionId:"summary-id"}).result();
  assert.equal(auxiliary.stopReason,"stop");
  assert.equal(store.continuity.binding(m.provider,"summary-id"),undefined);
  assert.equal(dispatched.at(-1)?.key,"first");
  store.currentSession = undefined;
  blocked=true;
  assert.equal((await router.wrap(provider).streamSimple(m,ctx([first,second]),{sessionId:"one"}).result()).stopReason,"error");
  assert.deepEqual(dispatched.map(d=>d.key),["first","first","first","first"]);
  blocked=false;
  assert.equal((await router.wrap(provider).streamSimple(m,ctx([first]),{sessionId:"other"}).result()).stopReason,"stop");
  assert.equal(dispatched.length,5);
  assert.equal(dispatched.at(-1)?.key,"second");
  assert.equal((dispatched.at(-1)?.history as {role:string}[]).some(m=>m.role==="assistant"),false);
  assert.equal((await router.wrap(provider).streamSimple(m,ctx(),{sessionId:"new"}).result()).stopReason,"stop");
  assert.equal(dispatched.at(-1)?.key,"second");
  const off = new AccountRouter(store,()=>({mode:"off",accounts:[]}));
  assert.equal((await off.wrap(provider).streamSimple(m,ctx([first]),{sessionId:"one"}).result()).stopReason,"stop");
  assert.equal(dispatched.length,7);
  assert.equal((dispatched.at(-1)?.history as {role:string}[]).some(m=>m.role==="assistant"),false);
  const report = store.usageReport().join("\n");
  assert.match(report,/cache read/);
  assert.match(report,/organization mismatch 3/); // repeated observation, not unique item count
  assert.match(report,/Local continuity refusals: 0/);
  assert.doesNotMatch(report,/same-opaque-item|first|second/);
});

test("missing JWT claims, native source changes, and endpoint changes fall back conservatively", t => {
  const root = mkdtempSync(join(tmpdir(), "jar-continuity-claims-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const c = new AccountContinuity(root);
  const partialJwt = (nonce: string) =>
    "header." + Buffer.from(JSON.stringify({ sub: "same", nonce })).toString("base64url") + ".sig";
  // Missing principal claims -> exact credential identity; token change requires portable replay.
  const id = c.authorize(account, "gen", model, context(), { sessionId: "partial", apiKey: partialJwt("1") });
  assert.equal(c.authorize(account, "gen", model, context(), { sessionId: "partial", apiKey: partialJwt("1") }), id);
  assert.notEqual(c.authorize(account, "gen", model, context(), { sessionId: "partial", apiKey: partialJwt("2") }),id);
  // Source and baseUrl are part of identity.
  const nativeAcc = { ...account, source: "native" as const };
  const tok = token("A", "1");
  c.authorize(nativeAcc, "gen", model, context(), { sessionId: "native-s", apiKey: tok });
  assert.notEqual(c.authorize(account, "gen", model, context(), { sessionId: "native-s", apiKey: tok }),c.authorize(nativeAcc, "gen", model, context(), { sessionId: "native-s", apiKey: tok }));
  assert.notEqual(c.authorize(nativeAcc, "gen", { ...model, baseUrl: "https://other.invalid" } as Model<Api>, context(), { sessionId: "native-s", apiKey: tok }),c.authorize(nativeAcc, "gen", model, context(), { sessionId: "native-s", apiKey: tok }));
});

test("binding respects allowlist/pin exclusions, keeps quota-first tool-loop affinity, and attributes delayed usage accurately", async t => {
  const root = mkdtempSync(join(tmpdir(), "jar-account-matrix-"));
  t.after(() => { rmSync(root, { recursive: true, force: true }); delete process.env.JAR_MTX_A; delete process.env.JAR_MTX_B; });
  process.env.JAR_MTX_A = "key-a";
  process.env.JAR_MTX_B = "key-b";
  const store = new AccountStore(root);
  const m = { ...model, provider: "openai", api: "openai-responses", name: "Fixture", reasoning: true, input: ["text"], contextWindow: 1000, maxTokens: 100, cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } } as Model<Api>;
  for (const [name, env] of [["a", "JAR_MTX_A"], ["b", "JAR_MTX_B"]] as const) {
    store.reserve(name);
    store.save({ name, provider: m.provider, version: 1, auth: "env", env });
  }
  const future = Date.now() + 3_600_000;
  store.updateHealth("a", () => ({ checkedAt: Date.now(), quota: { fiveHour: { used: 20, resetsAt: future } } }));
  store.updateHealth("b", () => ({ checkedAt: Date.now(), quota: { fiveHour: { used: 80, resetsAt: future } } }));
  let seq = 0;
  let releaseDelayed: (() => void) | undefined;
  let delayedStarted: (() => void) | undefined;
  let delayNext = false;
  let abortNext = false;
  const dispatched: string[] = [];
  const provider: Provider = {
    id: "openai", name: "Fixture", auth: { apiKey: { name: "key", resolve: async () => ({ auth: { apiKey: "native" } }) } }, getModels: () => [m],
    stream: (mm, cc, oo) => provider.streamSimple(mm, cc, oo as SimpleStreamOptions),
    streamSimple: (_m, _c, options) => {
      dispatched.push(options?.apiKey ?? "none");
      const stream = createAssistantMessageEventStream();
      void (async () => {
        if (abortNext) {
          abortNext = false;
          const zeroUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
          stream.push({ type: "error", reason: "aborted", error: { ...msg, provider: m.provider, api: m.api, model: m.id, content: [], stopReason: "aborted", usage: zeroUsage } });
          stream.end();
          return;
        }
        if (delayNext) {
          delayNext = false;
          delayedStarted?.();
          await new Promise<void>(resolve => { releaseDelayed = resolve; });
        }
        // Older Pi compatibility: no diagnostics property on assistant message.
        const response: AssistantMessage = {
          role: "assistant", provider: m.provider, api: m.api, model: m.id, timestamp: ++seq, stopReason: "stop",
          content: [{ type: "thinking", thinking: "", thinkingSignature: "sig-" + seq }, { type: "toolCall", id: "call-" + seq, name: "read", arguments: {} }],
          usage: { input: 10, output: 5, cacheRead: 10, cacheWrite: 0, totalTokens: 25, cost: { input: 0.01, output: 0.01, cacheRead: 0, cacheWrite: 0, total: 0.02 } }
        };
        stream.push({ type: "start", partial: response });
        stream.push({ type: "done", reason: "stop", message: response });
        stream.end();
      })();
      return stream;
    },
    classify: async (_m, _c, _o) => ({
      api: m.api, answers: {}, model: m.id, provider: m.provider, stopReason: "stop", timestamp: ++seq,
      usage: { input: 4, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 5, cost: { input: 0.004, output: 0.001, cacheRead: 0, cacheWrite: 0, total: 0.005 } }
    })
  };
  let policy: { mode: "quota-first" | "off"; accounts: string[]; pinned?: Record<string, string> } = { mode: "quota-first", accounts: [] };
  const router = new AccountRouter(store, () => policy);
  const wrapped = router.wrap(provider);

  // Quota-first picks "a" (80% > 20%) for session "q1", then keeps "a" on tool loop even after "b" has more quota.
  const turn1 = await wrapped.streamSimple(m, normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 1 }] }), { sessionId: "q1" }).result();
  assert.equal(turn1.stopReason, "stop");
  assert.equal(dispatched.at(-1), "key-a");
  store.updateHealth("a", () => ({ checkedAt: Date.now(), quota: { fiveHour: { used: 90, resetsAt: future } } }));
  store.updateHealth("b", () => ({ checkedAt: Date.now(), quota: { fiveHour: { used: 5, resetsAt: future } } }));
  const toolLoopCtx = normalizeContext({ messages: [
    { role: "user", content: "hi", timestamp: 1 },
    turn1,
    { role: "toolResult", toolCallId: "call-1", toolName: "read", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 2 }
  ] });
  const turn2 = await wrapped.streamSimple(m, toolLoopCtx, { sessionId: "q1" }).result();
  assert.equal(turn2.stopReason, "stop");
  assert.equal(dispatched.at(-1), "key-a");

  // Profile allowlist excluding "a" or pinning "b" refuses instead of silently switching session "q1".
  policy = { mode: "quota-first", accounts: ["b"] };
  assert.equal((await wrapped.streamSimple(m, toolLoopCtx, { sessionId: "q1" }).result()).stopReason, "error");
  policy = { mode: "quota-first", accounts: [], pinned: { openai: "b" } };
  assert.equal((await wrapped.streamSimple(m, toolLoopCtx, { sessionId: "q1" }).result()).stopReason, "error");
  policy = { mode: "quota-first", accounts: [] };

  // Delayed usage during concurrent account switch still attributes to original dispatched account "a".
  delayNext = true;
  const started = new Promise<void>(resolve => { delayedStarted = resolve; });
  const inFlight = wrapped.streamSimple(m, toolLoopCtx, { sessionId: "q1" }).result();
  await started;
  policy = { mode: "quota-first", accounts: [], pinned: { openai: "b" } };
  const otherSession = await wrapped.streamSimple(m, normalizeContext({ messages: [{ role: "user", content: "other", timestamp: 3 }] }), { sessionId: "q2" }).result();
  assert.equal(otherSession.stopReason, "stop");
  assert.equal(dispatched.at(-1), "key-b");
  releaseDelayed?.();
  assert.equal((await inFlight).stopReason, "stop");

  // Canceled request with zero usage does not inflate unknownCost.
  abortNext = true;
  const aborted = await wrapped.streamSimple(m, normalizeContext({ messages: [{ role: "user", content: "cancel", timestamp: 4 }] }), { sessionId: "q2" }).result();
  assert.equal(aborted.stopReason, "aborted");

  // Native auxiliary requests remain usable after routing is disabled.
  policy = { mode: "off", accounts: [] };
  const badClassify = await wrapped.classify!(m as never, {} as never, { sessionId: "q1" } as never);
  assert.equal(badClassify.stopReason, "stop");

  const report = store.usageReport().join("\n");
  assert.match(report, /a: 3 requests · input 30 · output 15 · cache read 30 · cache write 0 · cache-read ratio 50\.0% · Pi catalog cost estimate \$0\.0600 · unknown cost requests 0 · provider reasoning removal observations 0 \(organization mismatch 0\)/);
  assert.match(report, /b: 2 requests · input 10 · output 5 · cache read 10 · cache write 0 · cache-read ratio 50\.0% · Pi catalog cost estimate \$0\.0200 · unknown cost requests 0/);
  assert.match(report, /Local continuity refusals: 0/);
});

test("legacy transcript recovery preserves visible text and tool pairs without replaying opaque state", t => {
  const root = mkdtempSync(join(tmpdir(), "jar-legacy-history-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const c = new AccountContinuity(root);
  const old: AssistantMessage = {
    ...msg, responseId: "resp_foreign", content: [
      { type: "thinking", thinking: "", thinkingSignature: "encrypted-foreign", redacted: true },
      { type: "text", text: "Previous work", textSignature: "msg_foreign" },
      { type: "toolCall", id: "call_old|fc_foreign", name: "read", arguments: { path: "src/main.ts" }, thoughtSignature: "foreign", namespace: "foreign" }
    ]
  };
  const history = normalizeContext({ messages: [
    { role: "user", content: "Fix project", timestamp: 0 },
    old,
    { role: "toolResult", toolCallId: "call_old|fc_foreign", toolName: "read", timestamp: 2, isError: false, content: [{ type: "text", text: "source" }] }
  ] });
  const before = JSON.stringify(history);
  const options = { sessionId: "legacy", apiKey: token("A", "1") };
  const identity = c.authorize(account, "gen", model, history, options);
  const sanitized = c.portableContext(model, history, identity);
  const serialized = JSON.stringify(sanitized);
  assert.doesNotMatch(serialized, /encrypted-foreign|msg_foreign|resp_foreign|fc_foreign|foreign/);
  assert.match(serialized, /Previous work/);
  assert.match(serialized, /src\/main.ts/);
  assert.match(serialized, /source/);
  const a = sanitized.messages.find(m => m.role === "assistant") as AssistantMessage;
  const call = a.content.find(b => b.type === "toolCall");
  const result = sanitized.messages.find(m => m.role === "toolResult");
  assert.ok(call && result?.role === "toolResult");
  assert.equal(call.id, result.toolCallId);
  assert.match(call.id, /^call_jar_[a-f0-9]{32}$/);
  assert.equal(JSON.stringify(history), before, "no saved transcript mutation");
  assert.deepEqual(c.portableContext(model, history, identity), sanitized, "deterministic replay");
  assert.notEqual(c.wireOptions(options, identity, model)?.sessionId, options.sessionId);
  assert.notEqual(c.wireOptions(options, identity, { ...model, id: "new-model" })?.sessionId, c.wireOptions(options, identity, model)?.sessionId);
  // New messages from the actually dispatched account replay exactly on the same model.
  c.record(old, identity);
  assert.deepEqual(c.portableContext(model, history, identity), history);
  const changedIdentity = c.authorize(account, "gen", model, history, { ...options, apiKey: token("B", "2") });
  assert.notEqual(changedIdentity, identity);
  assert.equal(JSON.stringify(c.portableContext(model, history, changedIdentity)), serialized);
});

test("real router keeps one visible session across legacy resume, provider/model switch, and native off", async t => {
  const root = mkdtempSync(join(tmpdir(), "jar-provider-switch-"));
  t.after(() => { rmSync(root, { recursive: true, force: true }); delete process.env.JAR_SWITCH_A; delete process.env.JAR_SWITCH_B; });
  process.env.JAR_SWITCH_A = "routed-key-a";
  process.env.JAR_SWITCH_B = "routed-key-b";
  const store = new AccountStore(root);
  const a = { ...model, provider: "openai", api: "openai-responses", id: "alpha", name: "Alpha", input: ["text"], reasoning: true, contextWindow: 1000, maxTokens: 100, cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } } as Model<Api>;
  const b = { ...a, provider: "anthropic", api: "anthropic-messages", id: "beta", name: "Beta" } as Model<Api>;
  for (const [name, m, env] of [["a", a, "JAR_SWITCH_A"], ["b", b, "JAR_SWITCH_B"]] as const) {
    store.reserve(name); store.save({ name, provider: m.provider, version: 1, auth: "env", env });
  }
  let seq = 10;
  const dispatched: { key?: string; wire?: string; model: string; context: TranscriptContext }[] = [];
  const makeProvider = (m: Model<Api>): Provider => {
    const p: Provider = {
      id: m.provider, name: m.provider, getModels: () => [m, { ...m, id: m.id + "-2" }],
      auth: { apiKey: { name: "key", resolve: async () => ({ auth: { apiKey: "native-key" } }) } },
      stream: (mm, cc, oo) => p.streamSimple(mm, cc, oo as SimpleStreamOptions),
      streamSimple: (mm, cc, oo) => {
        dispatched.push({ key: oo?.apiKey, wire: oo?.sessionId, model: mm.id, context: cc });
        const stream = createAssistantMessageEventStream();
        const answer: AssistantMessage = {
          ...msg, provider: mm.provider, api: mm.api, model: mm.id, timestamp: ++seq, stopReason: "stop",
          content: [{ type: "thinking", thinking: "", thinkingSignature: "signature-" + seq }, { type: "text", text: "work-" + seq }],
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
        };
        stream.push({ type: "start", partial: answer }); stream.push({ type: "done", reason: "stop", message: answer }); stream.end();
        return stream;
      }
    };
    return p;
  };
  let policy: { mode: "sticky" | "off"; accounts: string[] } = { mode: "sticky", accounts: [] };
  const router = new AccountRouter(store, () => policy);
  const pa = router.wrap(makeProvider(a)); const pb = router.wrap(makeProvider(b));
  const legacy = { ...msg, provider: a.provider, api: a.api, model: a.id, responseId: "foreign-response", content: [{ type: "thinking" as const, thinking: "", thinkingSignature: "legacy-secret" }, { type: "text" as const, text: "legacy progress" }] };
  const history = (...messages: AssistantMessage[]) => normalizeContext({ messages: [{ role: "user", content: "continue", timestamp: 1 }, ...messages] });
  const options = { sessionId: "visible-session" };
  store.currentSession = () => ({ id: "visible-session", hasHistory: () => true });
  const one = await pa.streamSimple(a, history(legacy), options).result();
  assert.equal(one.stopReason, "stop");
  assert.match(JSON.stringify(dispatched.at(-1)?.context), /legacy progress/);
  assert.doesNotMatch(JSON.stringify(dispatched.at(-1)?.context), /legacy-secret|foreign-response/);
  const two = await pb.streamSimple(b, history(legacy, one), options).result();
  assert.equal(two.stopReason, "stop");
  assert.doesNotMatch(JSON.stringify(dispatched.at(-1)?.context), /signature-11|legacy-secret/);
  assert.match(JSON.stringify(dispatched.at(-1)?.context), /work-11/);
  assert.equal(store.continuity.binding("openai", options.sessionId)?.account, "a");
  assert.equal(store.continuity.binding("anthropic", options.sessionId)?.account, "b");
  const three = await pa.streamSimple(a, history(legacy, one, two), options).result();
  assert.equal(three.stopReason, "stop");
  assert.match(JSON.stringify(dispatched.at(-1)?.context), /signature-11/);
  assert.doesNotMatch(JSON.stringify(dispatched.at(-1)?.context), /signature-12/);
  const changed = { ...a, id: a.id + "-2" };
  const four = await pa.streamSimple(changed, history(legacy, one, two, three), options).result();
  assert.equal(four.stopReason, "stop");
  assert.doesNotMatch(JSON.stringify(dispatched.at(-1)?.context), /signature-11|signature-12|signature-13/);
  policy = { mode: "off", accounts: [] };
  const nativeOptions = { ...options, apiKey: "native-key" };
  const five = await pa.streamSimple(a, history(legacy, one, two, three, four), nativeOptions).result();
  assert.equal(five.stopReason, "stop");
  assert.doesNotMatch(JSON.stringify(dispatched.at(-1)?.context), /legacy-secret|signature-1[1-4]/);
  assert.match(JSON.stringify(dispatched.at(-1)?.context), /work-14/);
  const six = await pa.streamSimple(a, history(legacy, one, two, three, four, five), nativeOptions).result();
  assert.equal(six.stopReason, "stop");
  assert.match(JSON.stringify(dispatched.at(-1)?.context), /signature-15/);
  assert.deepEqual(dispatched.map(e => e.key), ["routed-key-a", "routed-key-b", "routed-key-a", "routed-key-a", "native-key", "native-key"]);
  assert.equal(dispatched[0]?.wire, dispatched[2]?.wire);
  assert.equal(dispatched[4]?.wire, dispatched[5]?.wire);
  assert.notEqual(dispatched[0]?.wire, dispatched[4]?.wire);
  assert.notEqual(dispatched[0]?.wire, dispatched[3]?.wire);
  assert.equal(options.sessionId, "visible-session");
});

test("previous session-wide bindings migrate only to their original provider without losing affinity", t => {
  const root = mkdtempSync(join(tmpdir(), "jar-legacy-binding-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const c = new AccountContinuity(root);
  const options = { sessionId: "old-session", apiKey: token("A","1") };
  const identity = c.authorize(account, "gen", model, context(), options);
  const dir = join(root, ".continuity-v1");
  const key = readFileSync(join(dir, "key"), "utf8");
  const hash = (value: unknown) => createHmac("sha256", key).update(JSON.stringify(value)).digest("hex");
  unlinkSync(join(dir, "session-provider-" + hash([options.sessionId, model.provider])));
  unlinkSync(join(dir, "routed-session-" + hash(options.sessionId)));
  writeFileSync(join(dir, "session-" + hash(options.sessionId)),
    JSON.stringify({ version: 1, provider: model.provider, account: account.name, identity }), { mode: 0o600 });
  const otherModel = { ...model, provider: "anthropic", api: "anthropic-messages" } as Model<Api>;
  assert.equal(c.binding(otherModel.provider, options.sessionId), undefined);
  assert.equal(c.binding(model.provider, options.sessionId)?.account, "a");
  const otherAccount = { ...account, provider: otherModel.provider, name: "other", auth: "env" as const, env: "TEST" };
  c.authorize(otherAccount, "gen-b", otherModel, context(msg), { ...options, apiKey: "other-key" });
  assert.equal(c.binding(otherModel.provider, options.sessionId)?.account, "other");
  assert.equal(c.authorize(account, "gen", model, context(), options), identity);
  assert.equal(c.binding(model.provider, options.sessionId)?.account, "a");
});

test("canonical fingerprints survive Pi message normalization and native OAuth refresh preserves replay identity", t => {
  const root = mkdtempSync(join(tmpdir(), "jar-continuity-norm-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const c = new AccountContinuity(root);
  const options = { sessionId: "norm", apiKey: token("A", "1") };
  const identity = c.authorize(account, "gen", model, context(), options);
  const original: AssistantMessage = {
    role: "assistant", provider: model.provider, api: model.api, model: model.id, timestamp: 42, responseId: "resp_1",
    stopReason: "toolUse",
    content: [
      { type: "thinking", thinking: "   " } as never,
      { type: "thinking", thinking: "", thinkingSignature: "enc-xyz" },
      { type: "text", text: "hello", textSignature: undefined } as never,
      { type: "toolCall", id: "call_1", name: "edit", arguments: { b: 2, a: 1, nested: { z: true, y: false } } }
    ],
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
  };
  c.record(original, identity);

  // Normalized reload: empty unsigned thinking dropped, keys reordered, transient fields added.
  const normalized: AssistantMessage = {
    ...original,
    content: [
      { type: "thinking", thinking: "", thinkingSignature: "enc-xyz", index: 0 } as never,
      { type: "text", text: "hello" },
      { type: "toolCall", id: "call_1", name: "edit", arguments: { a: 1, b: 2, nested: { y: false, z: true } }, partialJson: "{}" } as never
    ]
  };
  const replayed = c.portableContext(model, context(normalized), identity);
  assert.deepEqual(replayed.messages, [normalized]);

  // Native OAuth token refresh for the same principal/workspace keeps nativeIdentity stable; different workspace changes it.
  const native1 = c.nativeIdentity(model, { apiKey: token("A", "1") });
  const native2 = c.nativeIdentity(model, { apiKey: token("A", "2") });
  const nativeOther = c.nativeIdentity(model, { apiKey: token("B", "1") });
  assert.ok(native1);
  assert.equal(native1, native2);
  assert.notEqual(native1, nativeOther);
});
