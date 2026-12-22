import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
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
test("session binding persists, credential refresh preserves matched principal, replaced credential and workspace fail closed", t => {
  const root = mkdtempSync(join(tmpdir(), "jar-continuity-"));
  t.after(() => rmSync(root, {force:true,recursive:true}));
  const first = new AccountContinuity(root);
  const options = {sessionId:"one", apiKey:token("A","1")};
  const identity = first.authorize(account, "gen", model, context(), options);
  first.record(msg, identity);
  const next = new AccountContinuity(root);
  assert.equal(next.binding(model.provider,"one")?.account,"a");
  assert.equal(next.authorize(account,"gen",model,context(msg),{...options, apiKey:token("A","2")}), identity);
  assert.throws(() => next.authorize(account,"gen",model,context(msg),{...options,apiKey:token("B","1")}), /continuity/);
  assert.throws(() => next.authorize({...account,name:"b"},"gen",model,context(msg),{...options}), /continuity/);
  assert.throws(() => next.authorize(account,"replacement",model,context(),options), /bound/);
  assert.throws(() => next.rejectNative(model,context(msg),options), /routed account/);
  assert.throws(() => next.authorize(account,"gen",model,context({...msg,timestamp:2}),options), /prior assistant/);
  assert.throws(() => next.authorize({...account,name:"b"},"gen",model,context(msg),{apiKey:token("B","1")}), /continuity/);
  assert.equal(next.authorize(account,"gen",model,context(msg),{apiKey:token("A","2")}),identity);
  assert.equal(msg.content[0]?.type,"thinking");
  const files = readdirSync(join(root,".continuity-v1")).map(name=>readFileSync(join(root,".continuity-v1",name),"utf8")).join("\n");
  assert.ok(!files.includes("opaque") && !files.includes(options.apiKey) && !files.includes("test-issuer"));
});
test("opaque and environment key changes are incompatible; separate session may choose new account", t => {
  const root = mkdtempSync(join(tmpdir(),"jar-continuity-"));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  const c = new AccountContinuity(root);
  const opaque = {...account,auth:"env" as const,env:"KEY"};
  c.authorize(opaque,"gen",model,context(),{sessionId:"a",apiKey:"secret-a"});
  assert.throws(()=>c.authorize(opaque,"gen",model,context(),{sessionId:"a",apiKey:"secret-b"}),/bound/);
  assert.doesNotThrow(()=>c.authorize({...opaque,name:"b"},"gen",model,context(),{sessionId:"b",apiKey:"secret-b"}));
});

import { AccountStore } from "../src/account-store.ts";
import { AccountRouter } from "../src/account-router.ts";
import { createAssistantMessageEventStream, normalizeContext, type Provider, type SimpleStreamOptions } from "@earendil-works/pi-ai";
test("native runtime dispatch binds the session and never forwards history to a second key", async t => {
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
  assert.equal((await router.wrap(provider).streamSimple(m,ctx([first]),{sessionId:"other"}).result()).stopReason,"error");
  assert.equal(dispatched.length,4);
  assert.equal((await router.wrap(provider).streamSimple(m,ctx(),{sessionId:"new"}).result()).stopReason,"stop");
  assert.equal(dispatched.at(-1)?.key,"second");
  const off = new AccountRouter(store,()=>({mode:"off",accounts:[]}));
  assert.equal((await off.wrap(provider).streamSimple(m,ctx([first]),{sessionId:"one"}).result()).stopReason,"error");
  assert.equal(dispatched.length,5);
  const report = store.usageReport().join("\n");
  assert.match(report,/cache read/);
  assert.match(report,/organization mismatch 3/); // repeated observation, not unique item count
  assert.doesNotMatch(report,/same-opaque-item|first|second/);
});
